// I3's await rewrite without a parser: a scanner finds what acf-rewrite.js's walk of an acorn AST finds (the
// awaits of async functions and their operands, catch and finally blocks, for await, the functions themselves) and
// makes the same insertions at the same places, several times faster than acorn's parse. It knows only what it needs:
// tokens (strings, templates, regular expressions, comments), brackets, and enough of the expression grammar for an
// await's operand (a unary expression) and an async arrow's expression body (an assignment expression). Where it is not
// sure, it gives up (null) and the caller parses: a labelled for await, or one whose head or body it cannot delimit, an
// eval("...") string with an await, a / it cannot tell (a regular expression or a division) after a function body, a
// bracket that does not match, an HTML comment.
// The same tokens give what webpod_esm's rewrite of an ES module needs (esmScan, below).
// One scan at a time: its state is this module's (functions that stay the same from one scan to the next, which V8
// keeps optimized).
import { ACF_TEXT, AcfInsertions, acfBodyStart } from "./acf-rewrite.js";

const T = ACF_TEXT;

// Token types.
const NAME = 1, NUM = 2, STR = 3, TPL = 4, RE = 5, PUNC = 6, PRIV = 7;
// Punctuators the scan looks at; every other one is OP (it continues an expression).
const LBRACE = 1, RBRACE = 2, LPAREN = 3, RPAREN = 4, LBRACK = 5, RBRACK = 6, SEMI = 7, COMMA = 8, DOT = 9, QDOT = 10;
const ARROW = 11, QUEST = 12, COLON = 13, INC = 14, DEC = 15, BANG = 16, TILDE = 17, PLUS = 18, MINUS = 19, STAR = 20;
const DOTS = 21, AT = 22, ASSIGN = 23, OP = 30;
// A statement that is no expression's.
const STATEMENT = new Set(["if", "for", "while", "do", "try", "switch", "return", "throw", "var", "let", "const", "function", "class", "break", "continue", "with", "debugger", "import", "export"]);
// After these names a / starts a regular expression.
const RE_AFTER = new Set(["return", "typeof", "instanceof", "in", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await", "extends"]);
// A { token's kind: block, object (an expression), function body, class body.
const B_BLOCK = 1, B_OBJECT = 2, B_FN = 3, B_CLASS = 4;
// A template token's kind: whole, head (ends with ${), middle, tail.
const T_WHOLE = 0, T_HEAD = 1, T_MIDDLE = 2, T_TAIL = 3;
// A name's kind: K_KEY, in an object's or a class's body (where a keyword can be a key). Of every type, WATCH: a token
// the second pass looks at (a name that may be function, await, catch, finally, for or eval; an =>; the ( of a
// function's parameters).
const K_KEY = 1, WATCH = 8;

const isNl = (c) => c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
const isSpace = (c) => c === 32 || c === 9 || c === 11 || c === 12 || c === 0xa0 || c === 0xfeff || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x202f || c === 0x205f || c === 0x3000;
// ASCII classes: a name's start (a backslash: an escape), a name's part, a space, a line break.
const C_START = 1, C_PART = 2, C_SPACE = 4, C_NL = 8;
const CC = new Uint8Array(128);
for (let c = 0; c < 128; c++) {
  const az = (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 36 || c === 95;
  CC[c] = (az || c === 92 ? C_START : 0) | (az || (c >= 48 && c <= 57) ? C_PART : 0) | (c === 32 || c === 9 || c === 11 || c === 12 ? C_SPACE : 0) | (c === 10 || c === 13 ? C_NL : 0);
}
const isIdPart = (c) => (c < 128 ? (CC[c] & C_PART) !== 0 : true);
const NL = /[\n\r\u2028\u2029]/g;
/** The next line break from i (the end: none). */
const nextNl = (i) => { NL.lastIndex = i; return NL.test(src) ? NL.lastIndex - 1 : n; };

// ---- the scan's state ----
const E8 = new Uint8Array(0), E32 = new Int32Array(0);
let src = "", n = 0;
// Tokens: type, punctuator, start, end, after a line break, the matching bracket (of a bracket; a template's head and
// tail, each other's), kind.
let k = 0, cap = 0, ty = E8, pc = E8, st = E32, en = E32, nl = E8, mt = E32, kind = E8;
let sawNl = 0;
// Open brackets (token indexes; a template's ${ is its TPL token), open templates (their heads).
const stack = [], tplHead = [];

const grow = () => {
  cap *= 2;
  const g = (a, C) => { const b = new C(cap); b.set(a); return b; };
  ty = g(ty, Uint8Array); pc = g(pc, Uint8Array); st = g(st, Int32Array); en = g(en, Int32Array); nl = g(nl, Uint8Array); mt = g(mt, Int32Array); kind = g(kind, Uint8Array);
};
const push = (type, s, e) => { if (k === cap) grow(); ty[k] = type; st[k] = s; en[k] = e; if (sawNl) { nl[k] = 1; sawNl = 0; } return k++; };
const punc = (s, e, p) => { const t = push(PUNC, s, e); pc[t] = p; return t; };
const is = (t, w) => ty[t] === NAME && en[t] - st[t] === w.length && src.startsWith(w, st[t]);
const isP = (t, p) => t >= 0 && t < k && ty[t] === PUNC && pc[t] === p;
const dotted = (t) => t > 0 && ty[t - 1] === PUNC && (pc[t - 1] === DOT || pc[t - 1] === QDOT);
const topKind = () => (stack.length ? kind[stack[stack.length - 1]] : B_BLOCK);
// Before a key in an object's or a class's body: { , ; } * get set static async.
const keyStart = (q) => isP(q, LBRACE) || isP(q, COMMA) || isP(q, SEMI) || isP(q, RBRACE) || isP(q, STAR) || is(q, "get") || is(q, "set") || is(q, "static") || is(q, "async");

/** Whether a / after token t starts a regular expression; -1: cannot tell. */
const regexAfter = (t) => {
  if (t < 0) return 1;
  switch (ty[t]) {
    case NAME: return !dotted(t) && RE_AFTER.has(src.slice(st[t], en[t])) ? 1 : 0;
    case NUM: case STR: case RE: case PRIV: return 0;
    case TPL: return kind[t] === T_HEAD || kind[t] === T_MIDDLE ? 1 : 0;
  }
  const p = pc[t];
  if (p === RPAREN) { const b = mt[t] - 1; return b >= 0 && !is(b, "switch") && !is(b, "catch") && control(b) ? 1 : 0; }
  if (p === RBRACK || p === INC || p === DEC) return 0;
  if (p === RBRACE) { const kd = kind[mt[t]]; return kd === B_BLOCK ? 1 : kd === B_OBJECT ? 0 : -1; }
  return 1;
};
/** Whether token o is a control statement's keyword before a ( (if, for, ...), not a method's name (static with()). */
const control = (o) => {
  if (o > 0 && is(o, "await") && is(o - 1, "for") && !dotted(o - 1)) return true;
  if (o < 0 || ty[o] !== NAME || dotted(o) || !(is(o, "if") || is(o, "while") || is(o, "for") || is(o, "with") || is(o, "switch") || is(o, "catch"))) return false;
  const top = topKind();
  return (top !== B_CLASS && top !== B_OBJECT) || !keyStart(o - 1);
};
/** The kind of the { token t, from what is before it. */
const braceKind = (t) => {
  const b = t - 1;
  if (b < 0) return B_BLOCK;
  if (ty[b] === PUNC) {
    const p = pc[b];
    if (p === RPAREN) return control(mt[b] - 1) ? B_BLOCK : B_FN;
    if (p === ARROW) return B_FN;
    if (p === SEMI || p === LBRACE || p === RBRACE) return topKind() === B_CLASS ? B_FN : B_BLOCK;
    if (p === COLON) return topKind() === B_OBJECT ? B_OBJECT : B_BLOCK;
    return B_OBJECT;
  }
  if (ty[b] === NAME && !dotted(b)) {
    if (is(b, "else") || is(b, "do") || is(b, "try") || is(b, "finally")) return B_BLOCK;
    if (is(b, "static") && topKind() === B_CLASS) return B_BLOCK;
    if (is(b, "return") || is(b, "typeof") || is(b, "case") || is(b, "in") || is(b, "of") || is(b, "yield") || is(b, "await") || is(b, "void") || is(b, "throw") || is(b, "new")) return B_OBJECT;
    // class X {, class X extends Y {: the class's body (the heritage's last token is a name or a bracket).
    for (let j = b, d = 0; j >= 0 && d < 64; j--, d++) {
      if (is(j, "class") && !dotted(j)) return B_CLASS;
      if (ty[j] === PUNC && (pc[j] === SEMI || pc[j] === LBRACE || pc[j] === RBRACE || pc[j] === ASSIGN || pc[j] === COMMA || pc[j] === LPAREN)) break;
    }
    return B_BLOCK;
  }
  if (ty[b] === PUNC || ty[b] === TPL) return B_OBJECT;
  return B_BLOCK;
};
/** A template's part from s, its text from j (after a backtick, or a ${'s }) to the next ${ or the closing backtick: after it (-1: no end). */
const template = (s, j, head) => {
  for (;;) {
    if (j >= n) return -1;
    const c = src.charCodeAt(j);
    if (c === 92) { j += 2; continue; }
    if (c === 96) { kind[push(TPL, s, j + 1)] = head ? T_WHOLE : T_TAIL; return j + 1; }
    if (c === 36 && src.charCodeAt(j + 1) === 123) { const t = push(TPL, s, j + 2); kind[t] = head ? T_HEAD : T_MIDDLE; stack.push(t); return j + 2; }
    j++;
  }
};

/** Pass 1: the tokens; 0, or why not. */
const tokens = () => {
  let i = 0;
  if (src.startsWith("#!")) i = nextNl(0);
  while (i < n) {
    const c = src.charCodeAt(i);
    const cl = c < 128 ? CC[c] : isNl(c) ? C_NL : isSpace(c) ? C_SPACE : C_START;
    if (cl & C_SPACE) { i++; continue; }
    if (cl & C_NL) { sawNl = 1; i++; continue; }
    if (cl & C_START) {
      let j = i + 1;
      while (j < n) {
        const e = src.charCodeAt(j);
        if (e < 128) { if (CC[e] & C_PART) j++; else if (e === 92) j += 6; else break; }
        else if (isSpace(e) || isNl(e)) break;
        else j++;
      }
      const t = push(NAME, i, j), len = j - i;
      // function, finally, for; await, catch; eval.
      if (c === 102 ? len === 8 || len === 7 || len === 3 : len === 5 ? c === 97 || c === 99 : len === 4 && c === 101) {
        const o = stack.length ? stack[stack.length - 1] : -1;
        kind[t] = WATCH | (o >= 0 && ty[o] === PUNC && (kind[o] === B_OBJECT || kind[o] === B_CLASS) ? K_KEY : 0);
      }
      i = j;
      continue;
    }
    if (c === 47) {
      const d = src.charCodeAt(i + 1);
      if (d === 47) { i = nextNl(i + 2); continue; }
      if (d === 42) { const e = src.indexOf("*/", i + 2); if (e < 0) return 1; if (nextNl(i + 2) < e) sawNl = 1; i = e + 2; continue; }
      const re = regexAfter(k - 1);
      if (re < 0) return 2;
      if (re) {
        let j = i + 1, cls = false;
        for (;;) {
          if (j >= n) return 3;
          const e = src.charCodeAt(j);
          if (isNl(e)) return 4;
          if (e === 92) { j += 2; continue; }
          if (e === 91) cls = true; else if (e === 93) cls = false; else if (e === 47 && !cls) break;
          j++;
        }
        j++;
        while (j < n && isIdPart(src.charCodeAt(j))) j++;
        push(RE, i, j);
        i = j;
        continue;
      }
      const e = d === 61 ? 2 : 1;
      punc(i, i + e, OP);
      i += e;
      continue;
    }
    if (c === 35) { let j = i + 1; while (j < n && isIdPart(src.charCodeAt(j))) j++; push(PRIV, i, j); i = j; continue; }
    if ((c >= 48 && c <= 57) || (c === 46 && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57)) {
      let j = i + 1;
      const hex = c === 48 && (src.charCodeAt(j) | 32) === 120;
      while (j < n) {
        const e = src.charCodeAt(j);
        if (isIdPart(e) || e === 46) { j++; continue; }
        if ((e === 43 || e === 45) && !hex && (src.charCodeAt(j - 1) | 32) === 101) { j++; continue; }
        break;
      }
      push(NUM, i, j);
      i = j;
      continue;
    }
    if (c === 34 || c === 39) {
      let j = i + 1;
      for (;;) {
        if (j >= n) return 5;
        const e = src.charCodeAt(j);
        if (e === c) break;
        if (e === 92) { j += src.charCodeAt(j + 1) === 13 && src.charCodeAt(j + 2) === 10 ? 3 : 2; continue; }
        if (e === 10 || e === 13) return 6;
        j++;
      }
      push(STR, i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === 96) {
      const at = k, j = template(i, i + 1, true);
      if (j < 0) return 7;
      if (kind[at] === T_WHOLE) mt[at] = at; else tplHead.push(at);
      i = j;
      continue;
    }
    if (c === 123) {
      const t = punc(i, i + 1, LBRACE), kd = (kind[t] = braceKind(t));
      // A function's or a method's body after its parameters: the second pass looks at their (.
      if (kd === B_FN && isP(t - 1, RPAREN)) kind[mt[t - 1]] = WATCH;
      stack.push(t);
      i++;
      continue;
    }
    if (c === 40 || c === 91) { stack.push(punc(i, i + 1, c === 40 ? LPAREN : LBRACK)); i++; continue; }
    if (c === 125 || c === 41 || c === 93) {
      const o = stack.pop();
      if (o === undefined) return 8;
      if (c === 125 && ty[o] === TPL) {
        // The end of a template's ${...}: the template goes on.
        const at = k, j = template(i, i + 1, false);
        if (j < 0) return 9;
        if (kind[at] === T_TAIL) { const head = tplHead.pop(); mt[head] = at; mt[at] = head; }
        i = j;
        continue;
      }
      if (ty[o] !== PUNC || pc[o] !== (c === 125 ? LBRACE : c === 41 ? LPAREN : LBRACK)) return 10;
      const t = punc(i, i + 1, c === 125 ? RBRACE : c === 41 ? RPAREN : RBRACK);
      mt[o] = t; mt[t] = o;
      i++;
      continue;
    }
    // Other punctuators, the longest that matches.
    const d = src.charCodeAt(i + 1), e = src.charCodeAt(i + 2);
    let len = 1, id = OP;
    switch (c) {
      case 59: id = SEMI; break;
      case 44: id = COMMA; break;
      case 58: id = COLON; break;
      case 126: id = TILDE; break;
      case 64: id = AT; break;
      case 46: if (d === 46 && e === 46) { len = 3; id = DOTS; } else id = DOT; break;
      case 63:
        if (d === 46 && !(e >= 48 && e <= 57)) { len = 2; id = QDOT; }
        else if (d === 63) len = e === 61 ? 3 : 2;
        else id = QUEST;
        break;
      case 61:
        if (d === 62) { kind[punc(i, i + 2, ARROW)] = WATCH; i += 2; continue; }
        if (d === 61) len = e === 61 ? 3 : 2; else id = ASSIGN;
        break;
      case 33: if (d === 61) len = e === 61 ? 3 : 2; else id = BANG; break;
      case 60:
        if (d === 33 && e === 45) return 11;
        if (d === 60) len = e === 61 ? 3 : 2; else if (d === 61) len = 2;
        break;
      case 62:
        if (d === 62) { if (e === 62) len = src.charCodeAt(i + 3) === 61 ? 4 : 3; else len = e === 61 ? 3 : 2; }
        else if (d === 61) len = 2;
        break;
      case 43: if (d === 43) { len = 2; id = INC; } else if (d === 61) len = 2; else id = PLUS; break;
      case 45: if (d === 45) { len = 2; id = DEC; } else if (d === 61) len = 2; else id = MINUS; break;
      case 42: if (d === 42) len = e === 61 ? 3 : 2; else if (d === 61) len = 2; else id = STAR; break;
      case 37: case 94: if (d === 61) len = 2; break;
      case 38: if (d === 38) len = e === 61 ? 3 : 2; else if (d === 61) len = 2; break;
      case 124: if (d === 124) len = e === 61 ? 3 : 2; else if (d === 61) len = 2; break;
      default: return 12;
    }
    punc(i, i + len, id);
    i += len;
  }
  return stack.length || tplHead.length ? 13 : 0;
};

// ---- expressions: the last token of one that starts at token j (-1: not one the scan knows) ----
/** function [*] [name] ( ... ) { ... } */
const fnEnd = (j) => {
  let q = j + 1;
  if (isP(q, STAR)) q++;
  if (ty[q] === NAME) q++;
  if (!isP(q, LPAREN)) return -1;
  q = mt[q] + 1;
  return isP(q, LBRACE) ? mt[q] : -1;
};
const classEnd = (j) => {
  let q = j + 1;
  if (ty[q] === NAME && !is(q, "extends")) q++;
  if (is(q, "extends")) { q = lhsEnd(q + 1); if (q < 0) return -1; q++; }
  return isP(q, LBRACE) ? mt[q] : -1;
};
const primaryEnd = (j) => {
  if (j >= k) return -1;
  switch (ty[j]) {
    case NAME:
      if (is(j, "function")) return fnEnd(j);
      if (is(j, "class")) return classEnd(j);
      if (is(j, "async") && is(j + 1, "function") && !nl[j + 1]) return fnEnd(j + 1);
      return j;
    case NUM: case STR: case RE: case PRIV: return j;
    case TPL: return kind[j] === T_WHOLE ? j : kind[j] === T_HEAD ? mt[j] : -1;
    case PUNC: return pc[j] === LPAREN || pc[j] === LBRACK || pc[j] === LBRACE ? mt[j] : -1;
  }
  return -1;
};
/** Member accesses (and calls) after token e. */
const chain = (e, calls) => {
  for (;;) {
    const q = e + 1;
    if (q >= k) return e;
    if (isP(q, DOT)) { if (ty[q + 1] !== NAME && ty[q + 1] !== PRIV) return -1; e = q + 1; continue; }
    if (isP(q, QDOT)) {
      const r = q + 1;
      if (isP(r, LPAREN) || isP(r, LBRACK)) { e = mt[r]; continue; }
      if (ty[r] === NAME || ty[r] === PRIV) { e = r; continue; }
      return -1;
    }
    if (isP(q, LBRACK)) { e = mt[q]; continue; }
    if (calls && isP(q, LPAREN)) { e = mt[q]; continue; }
    if (ty[q] === TPL && (kind[q] === T_WHOLE || kind[q] === T_HEAD)) { e = kind[q] === T_WHOLE ? q : mt[q]; continue; }
    return e;
  }
};
const lhsEnd = (j) => {
  if (is(j, "new")) {
    if (isP(j + 1, DOT)) return chain(j + 2, true);
    let e = is(j + 1, "new") ? lhsEnd(j + 1) : primaryEnd(j + 1);
    if (e < 0) return -1;
    e = chain(e, false);
    if (e < 0) return -1;
    if (isP(e + 1, LPAREN)) e = mt[e + 1];
    return chain(e, true);
  }
  const e = primaryEnd(j);
  return e < 0 ? -1 : chain(e, true);
};
/** An await's operand (in an async function: await is an operator). */
const unaryEnd = (j) => {
  for (;;) {
    if (j >= k) return -1;
    if (ty[j] === PUNC && (pc[j] === BANG || pc[j] === TILDE || pc[j] === PLUS || pc[j] === MINUS || pc[j] === INC || pc[j] === DEC)) { j++; continue; }
    if (is(j, "typeof") || is(j, "void") || is(j, "delete") || is(j, "await")) { j++; continue; }
    break;
  }
  let e = lhsEnd(j);
  if (e < 0) return -1;
  if ((isP(e + 1, INC) || isP(e + 1, DEC)) && !nl[e + 1]) e++;
  return e;
};
/** Whether token t, after a line break, goes on with the expression before it (no semicolon inserted). */
const goesOn = (t) => {
  if (ty[t] === PUNC) { const p = pc[t]; return !(p === INC || p === DEC || p === BANG || p === TILDE || p === LBRACE || p === SEMI || p === DOTS || p === AT); }
  return ty[t] === TPL || is(t, "in") || is(t, "instanceof");
};
/**
 * An expression's last token from j: before a closing bracket or a line break that ends it; a statement's, its ; too;
 * an assignment expression's, before a ; a , or a : that is no conditional's.
 */
const exprEnd = (j, statement) => {
  let q = j, cond = 0, last = -1;
  while (q < k) {
    const y = ty[q];
    if (y === PUNC) {
      const p = pc[q];
      if (p === SEMI) return statement ? q : last;
      if (p === RPAREN || p === RBRACK || p === RBRACE) break;
      if (!statement) {
        if (p === COMMA) break;
        if (p === QUEST) cond++;
        else if (p === COLON) { if (!cond) break; cond--; }
      }
    }
    if (q > j && nl[q] && !goesOn(q)) break;
    if (y === PUNC && (pc[q] === LPAREN || pc[q] === LBRACK || pc[q] === LBRACE)) { last = mt[q]; q = last + 1; continue; }
    if (y === TPL) { if (kind[q] === T_MIDDLE || kind[q] === T_TAIL) break; if (kind[q] === T_HEAD) { last = mt[q]; q = last + 1; continue; } }
    last = q;
    q++;
  }
  return last;
};

// ---- pass 2: functions, awaits, catch, finally, for await ----
// A function (or the program): its last token, its body's { token or its expression body's =>.
class Frame {
  constructor(async, end, body, concise, program = false) { this.async = async; this.end = end; this.body = body; this.concise = concise; this.program = program; this.used = false; }
}
const frames = [], used = [];
let f = null;
const enter = (x) => { frames.push(x); f = x; };
const use = (x) => { if (!x.used) { x.used = true; used.push(x); } };
/** A name that is a key or a label (keywords are names there): a property's, a method's, a field's. */
const isKey = (t) => {
  if (isP(t + 1, COLON)) return true;
  if (!(kind[t] & K_KEY) || !keyStart(t - 1)) return false;
  return isP(t + 1, LPAREN) || isP(t + 1, ASSIGN) || isP(t + 1, SEMI) || isP(t + 1, RBRACE) || isP(t + 1, COMMA);
};
/** The first and the last token of the expression from a to z, without the parentheses around it (acorn's range). */
let ra = 0, rz = 0;
const unparen = (a, z) => { while (isP(a, LPAREN) && mt[a] === z && a + 1 <= z - 1) { a++; z--; } ra = a; rz = z; };
/** Pass 2: the insertions into b; 0, or why not. callers: a module's top-level awaits are the caller's. */
const functions = (b, evals, callers) => {
  let paramsOf = -1;
  for (let t = 0; t < k; t++) {
    if (!(kind[t] & WATCH)) continue;
    if (t > f.end) { do frames.pop(); while (frames.length > 1 && t > frames[frames.length - 1].end); f = frames[frames.length - 1]; }
    if (ty[t] === NAME) {
      if (dotted(t) || isKey(t)) continue;
      if (is(t, "function")) {
        const async = t > 0 && is(t - 1, "async") && !nl[t] && !dotted(t - 1);
        let q = t + 1;
        if (isP(q, STAR)) q++;
        if (ty[q] === NAME) q++;
        if (!isP(q, LPAREN) || !isP(mt[q] + 1, LBRACE)) return 14;
        const body = mt[q] + 1;
        paramsOf = q;
        enter(new Frame(async, mt[body], body, -1));
        continue;
      }
      if (f.async && is(t, "await")) {
        if (t > 0 && is(t - 1, "for")) continue;
        const e = unaryEnd(t + 1);
        if (e < 0) return 15;
        use(f);
        if (callers && f.program) continue;
        unparen(t + 1, e);
        b.open(st[t], T.v); b.close(en[e], T.vc); b.open(st[ra], T.t); b.close(en[rz], T.tc);
        continue;
      }
      if (is(t, "catch") && t > 0 && isP(t - 1, RBRACE) && (isP(t + 1, LPAREN) || isP(t + 1, LBRACE))) {
        if (f.async) { const body = isP(t + 1, LPAREN) ? mt[t + 1] + 1 : t + 1; if (!isP(body, LBRACE)) return 17; b.open(st[body] + 1, T.k, false, f); }
        continue;
      }
      if (is(t, "finally") && t > 0 && isP(t - 1, RBRACE) && isP(t + 1, LBRACE)) {
        if (f.async) b.open(st[t + 1] + 1, T.k, false, f);
        continue;
      }
      if (is(t, "for") && is(t + 1, "await")) {
        if (!f.async || (callers && f.program)) continue;
        if (t > 0 && isP(t - 1, COLON)) return 18;
        const head = t + 2;
        if (!isP(head, LPAREN)) return 19;
        // for await (h of y): the one of at the head's top that is no declaration's name, nor a property's (x.of).
        let of = -1;
        for (let q = head + 1; q < mt[head]; q++) {
          if (ty[q] === PUNC && (pc[q] === LPAREN || pc[q] === LBRACK || pc[q] === LBRACE)) { q = mt[q]; continue; }
          if (ty[q] === TPL && kind[q] === T_HEAD) { q = mt[q]; continue; }
          if (is(q, "of") && !dotted(q) && !(is(q - 1, "const") || is(q - 1, "let") || is(q - 1, "var"))) { if (of >= 0) return 23; of = q; }
        }
        if (of < 0 || of + 1 > mt[head] - 1) return 23;
        const body = mt[head] + 1;
        let end;
        if (isP(body, LBRACE)) end = mt[body];
        else {
          // A body that is one statement: an expression's, to its semicolon.
          if (ty[body] === NAME && STATEMENT.has(src.slice(st[body], en[body]))) return 20;
          end = exprEnd(body, true);
          if (end < 0) return 20;
        }
        use(f);
        unparen(of + 1, mt[head] - 1);
        const block = isP(body, LBRACE);
        b.open(st[t], T.forOpen); b.close(en[end], T.forClose);
        b.open(st[ra], T.forRight); b.close(en[rz], T.tc);
        b.open(st[body], T.forBody + (block ? "" : "{ ")); b.close(en[end], (block ? "" : " }") + T.forBodyClose);
        continue;
      }
      // An eval string that may have an await (in escapes too): acorn's.
      if (evals && is(t, "eval") && isP(t + 1, LPAREN) && ty[t + 2] === STR && /await|\\[ux]/.test(src.slice(st[t + 2], en[t + 2]))) return 21;
      continue;
    }
    const p = pc[t];
    if (p === ARROW) {
      let async = false;
      if (isP(t - 1, RPAREN)) { const o = mt[t - 1]; async = o > 0 && is(o - 1, "async") && !nl[o] && !dotted(o - 1); }
      else if (ty[t - 1] === NAME) async = t > 1 && is(t - 2, "async") && !nl[t - 1] && !dotted(t - 2);
      if (isP(t + 1, LBRACE)) { enter(new Frame(async, mt[t + 1], t + 1, -1)); continue; }
      if (!async) continue;
      const e = exprEnd(t + 1, false);
      if (e < 0) return 22;
      enter(new Frame(true, e, -1, t));
      continue;
    }
    if (p === LPAREN && t !== paramsOf) {
      // A method (or getter, setter, constructor): key ( ... ) {, the key a name, a string, a number or [computed].
      let key = t - 1;
      if (isP(key, RBRACK)) key = mt[key];
      else if (!(ty[key] === NAME || ty[key] === STR || ty[key] === NUM || ty[key] === PRIV)) continue;
      let m = key - 1;
      if (isP(m, STAR)) m--;
      const async = m >= 0 && is(m, "async") && !nl[m + 1];
      const body = mt[t] + 1;
      enter(new Frame(async, mt[body], body, -1));
    }
  }
  // Each function's var __wp_f, in the order they were first used (as acfEdits).
  for (const x of used) {
    if (x.program) { b.open(src.startsWith("#!") ? (src.indexOf("\n") + 1 || n) : 0, T.program, true); continue; }
    if (x.concise >= 0) { b.open(en[x.concise], T.conciseOpen, true); b.close(en[x.end], T.conciseClose, true); continue; }
    // The directive prologue: strings alone in their statements.
    let q = x.body + 1, p = -1;
    while (ty[q] === STR) {
      const y = q + 1;
      if (isP(y, SEMI)) { p = en[y]; q = y + 1; continue; }
      if (isP(y, RBRACE) || (nl[y] && !goesOn(y))) { p = en[q]; q = y; continue; }
      break;
    }
    const [at, text] = acfBodyStart(src, p, st[x.body]);
    b.open(at, text, true);
  }
  return 0;
};

/** Why the last scan gave up (0: it did not), for tests. */
export let acfScanFailed = 0;

const kept = (x) => x.used;
const begin = (code) => {
  src = code; n = code.length;
  // About one token in five characters.
  k = 0; cap = (n >> 2) + 64; sawNl = 1;
  ty = new Uint8Array(cap); pc = new Uint8Array(cap); st = new Int32Array(cap); en = new Int32Array(cap); nl = new Uint8Array(cap); mt = new Int32Array(cap); kind = new Uint8Array(cap);
  stack.length = 0; tplHead.length = 0; frames.length = 0; used.length = 0;
};
const done = () => {
  src = ""; ty = pc = nl = kind = E8; st = en = mt = E32; f = null;
  stack.length = 0; tplHead.length = 0; frames.length = 0; used.length = 0;
};
const scan = (code, module, topLevel, evals) => {
  begin(code);
  try {
    acfScanFailed = tokens();
    if (acfScanFailed) return null;
    const b = new AcfInsertions();
    enter(new Frame(module, k, -1, -1, true));
    acfScanFailed = functions(b, evals, !topLevel);
    return acfScanFailed ? null : b.edits(kept);
  } finally { done(); }
};

// The engines optimize the scan's functions as they run, for what each branch has seen: code optimized in the middle
// of a big source is thrown away at the first branch it had not seen. Before the first big one, a small source that
// goes through them all, a few times.
const WARM = [
  "/* a\n b */ // c", "'use strict'; var a = 1, b = 0x1F + 1.5e-3 + .5 + 10n + 1_000, s = \"q\\\"x\" + 'q\\'x', re = /[/]x\\/y/gi, q = a / b / (c) / [d] / e++;",
  "let t = `x${a + `in${b}`} y ${c}z`, w = `w`; label: for (let i = 0; i < 1; i++) { if (i % 2) continue label; else break; }",
  "while (a < b && b > c || !d) { a += 1; a -= 1; a *= a ** 2; a **= 2; a /= 2; a %= 2; a <<= 1; a >>= 1; a >>>= 1; a &= 1; a |= 1; a ^= 1; a &&= 1; a ||= 1; a ??= 1; --a; }",
  "do { x = a ? b : c; y = a?.b?.[c]?.(d) ?? e; z = ~a ^ b & c | d << 1 >> 2 >>> 3; x = a <= b >= c == d != e === f !== g; } while (false);",
  "switch (a) { case 1: break; default: } try { throw new Error(); } catch (e) { void e; } finally { typeof a; delete a.b; } try {} catch {}",
  "const o = { a, b: 1, [c]: 2, 's': 3, 4: 5, get g() { return 1; }, set g(v) {}, m() {}, async am() { await a; }, *gen() { yield 1; }, async *ag() { yield* a; yield; for await (const x of y) {} }, await: 1, yield: 2, function: 3, catch() {}, for: 4, eval: 5, ...r };",
  "class K extends B { #p = 1; static s = 2; static { i(); } constructor() { super(); this.#p++; } get x() { return this.#p; } static async m() { await this.#p; } with() {} if() {} }",
  "const df = (a, b = 1, ...c) => a, fn = async function n(a, b) { 'use strict'; await (a, b); await a.b[c](d)`t`; await new X(); await new.target; await -a; await typeof a; await await a; await import('x');",
  "for await (const x of y) z(x); for await (const x of y) { await x; } return await a++; };",
  "const ar = [async () => await a, async x => await x, async (x) => { await x; }, () => 1, x => x, (a, b) => { return a + b; }];",
  "async function* g() { yield a; yield* b; const v = yield; } function* h() { yield 1; } eval('1'); if (a) /re/.test(b); a = b\n/c/g; \\u0061 = 1; ü = 2; await x;",
].join("\n");
const WARM_MIN = 64 * 1024;
let warmed = false;
const warm = () => { warmed = true; for (let i = 0; i < 8; i++) { scan(WARM, true, true, true); esm(WARM_ESM); syncEsm(WARM_SYNC); } };

/** The edits of acfEdits(src, parse(src), ...) for code, or null where the scan cannot tell (the caller parses). */
export function acfScan(code, { module = false, topLevel = true, evals = true } = {}) {
  if (!warmed && code.length >= WARM_MIN) warm();
  return scan(code, module, topLevel, evals);
}

// ---- ES modules: what webpod_esm's rewrite of a module for the realm's engine needs (impl-esm.js), from the
// tokens instead of acorn's AST: the module specifiers of its imports and exports from (with their with { ... }),
// whether it has a default export, its import() calls and its Function / new Function callees. Where it is not sure, it
// gives up (null) and the caller parses: a specifier, an attribute or an export name with an escape, import( or
// Function( followed by a { other than a method's (of an object or a class: a call before a block?), a declaration it
// does not know. ----
let sources = [], calls = [], callees = [], hasDefault = false;
// The open brackets at a token (their tokens; a template's ${ is its TPL token).
const opens = [];
/** Whether the name at token t is a method's (in an object's or a class's body, at a key's place). */
const method = (t) => {
  const o = opens.length ? opens[opens.length - 1] : -1;
  return o >= 0 && ty[o] === PUNC && pc[o] === LBRACE && (kind[o] === B_CLASS || kind[o] === B_OBJECT) && keyStart(t - 1);
};
/** A string token's value, or null (it has an escape). */
const strValue = (t) => { const s = src.slice(st[t] + 1, en[t] - 1); return s.indexOf("\\") < 0 ? s : null; };
/** Whether token t, an export name, is default (a string one checked for escapes before). */
const isDefault = (t) => is(t, "default") || (ty[t] === STR && en[t] - st[t] === 9 && src.startsWith("default", st[t] + 1));
/** The module specifier at token q (a string) and its with { ... }, to sources: the token after them, or -1. */
const specifier = (q) => {
  if (ty[q] !== STR) return -1;
  const value = strValue(q);
  if (value === null) return -1;
  let w = q + 1, attributes, close = -1;
  if (is(w, "with") && isP(w + 1, LBRACE)) {
    const rb = mt[w + 1], pairs = [];
    for (let a = w + 2; a < rb; ) {
      if (!(ty[a] === NAME || ty[a] === STR) || !isP(a + 1, COLON) || ty[a + 2] !== STR) return -1;
      const key = ty[a] === NAME ? src.slice(st[a], en[a]) : strValue(a), v = strValue(a + 2);
      if (key === null || v === null || key.indexOf("\\") >= 0 || pairs.some((p) => p[0] === key)) return -1;
      pairs.push([key, v]);
      a += 3;
      if (isP(a, COMMA)) a++;
      else if (a !== rb) return -1;
    }
    if (pairs.length) { attributes = Object.fromEntries(pairs); close = en[rb]; }
    w = rb + 1;
  } else if (is(w, "assert")) return -1;
  sources.push([st[q], en[q], value, attributes, close]);
  return w;
};
/** The pass over the tokens; 0, or why not. */
const esmPass = () => {
  opens.length = 0;
  for (let t = 0; t < k; t++) {
    const y = ty[t];
    if (y === PUNC) {
      const p = pc[t];
      if (p === LPAREN || p === LBRACK || p === LBRACE) opens.push(t);
      else if (p === RPAREN || p === RBRACK || p === RBRACE) opens.pop();
      continue;
    }
    if (y === TPL) { if (kind[t] === T_HEAD) opens.push(t); else if (kind[t] === T_TAIL) opens.pop(); continue; }
    if (y !== NAME || dotted(t)) continue;
    const len = en[t] - st[t], c = src.charCodeAt(st[t]), depth = opens.length;
    if (len === 6 && c === 105 && is(t, "import")) {
      if (isP(t + 1, LPAREN)) {
        const close = mt[t + 1];
        if (isP(close + 1, LBRACE)) { if (method(t)) continue; return 31; }
        // Its first argument: to a comma outside brackets, or its ).
        let q = t + 2, last = -1;
        while (q < close) {
          if (ty[q] === PUNC) {
            const p = pc[q];
            if (p === COMMA) break;
            if (p === LPAREN || p === LBRACK || p === LBRACE) { last = mt[q]; q = last + 1; continue; }
          } else if (ty[q] === TPL && kind[q] === T_HEAD) { last = mt[q]; q = last + 1; continue; }
          last = q++;
        }
        if (last < 0) return 32;
        calls.push([st[t], st[t + 2], en[last]]);
        continue;
      }
      if (depth || isP(t + 1, DOT)) continue;
      // import "x"; import a, * as b from "x"; import { c as d, "e" as f } from "x"
      let q = t + 1;
      if (ty[q] !== STR) {
        while (q < k && (ty[q] === NAME || isP(q, COMMA) || isP(q, STAR) || isP(q, LBRACE))) q = isP(q, LBRACE) ? mt[q] + 1 : q + 1;
        if (!is(q - 1, "from")) return 33;
      }
      const after = specifier(q);
      if (after < 0) return 34;
      t = after - 1;
      continue;
    }
    if (len === 6 && c === 101 && !depth && is(t, "export")) {
      const q = t + 1;
      if (is(q, "default")) { hasDefault = true; continue; }
      if (isP(q, STAR)) {
        // export * from "x"; export * as a from "x"
        let r = q + 1;
        if (is(r, "as")) {
          const x = r + 1;
          if (ty[x] === STR ? strValue(x) === null : ty[x] !== NAME) return 35;
          if (isDefault(x)) hasDefault = true;
          r = x + 1;
        }
        if (!is(r, "from")) return 36;
        const after = specifier(r + 1);
        if (after < 0) return 37;
        t = after - 1;
        continue;
      }
      if (isP(q, LBRACE)) {
        // export { a, b as c, d as default } [from "x"]: the names exported are before each , and the }.
        const rb = mt[q];
        for (let a = q + 1; a <= rb; a++) {
          if (a !== rb && !isP(a, COMMA)) continue;
          const x = a - 1;
          if (ty[x] === STR && strValue(x) === null) return 38;
          if (x > q && isDefault(x)) hasDefault = true;
        }
        if (is(rb + 1, "from")) {
          const after = specifier(rb + 2);
          if (after < 0) return 39;
          t = after - 1;
        } else t = rb;
      }
      continue;
    }
    if (len === 8 && c === 70 && is(t, "Function")) {
      // Not a declaration's name (function Function, class Function); a call's, an optional one's, a new's.
      const b = t - 1, x = t + 1;
      if (b >= 0 && (is(b, "function") || is(b, "class") || (isP(b, STAR) && is(b - 1, "function")))) continue;
      // In parentheses, (Function)(...) and new (Function)(...): acorn's callee is the name in them, not told here.
      if (isP(b, LPAREN) && mt[b] === x) {
        let lb = b, rx = x;
        while (isP(lb - 1, LPAREN) && mt[lb - 1] === rx + 1) { lb--; rx++; }
        if (isP(rx + 1, LPAREN) || (isP(rx + 1, QDOT) && isP(rx + 2, LPAREN)) || (is(lb - 1, "new") && !dotted(lb - 1))) return 41;
        continue;
      }
      if (isP(x, LPAREN)) {
        if (isP(mt[x] + 1, LBRACE)) { if (method(t)) continue; return 40; }
        callees.push([st[t], en[t]]);
      } else if ((isP(x, QDOT) && isP(x + 1, LPAREN)) || (b >= 0 && is(b, "new") && !dotted(b) && !(isP(x, DOT) || isP(x, QDOT) || isP(x, LBRACK) || ty[x] === TPL))) {
        callees.push([st[t], en[t]]);
      }
    }
  }
  return 0;
};
const WARM_ESM = WARM + "\nimport a, * as b from 'a'; import { c as d, 'e' as f } from \"b\" with { type: 'json' }; import 'c'; export * from 'd'; export * as g from 'e'; export { h, i as default } from 'f'; export default 1; export { j }; export const k = new Function('a', 'return import(a)'), l = Function('b'); import.meta.url;";
// WARM without its top-level await (the sync scan gives up there), and an ES module's forms it alone looks at.
const WARM_SYNC = WARM.replace(/ await x;$/m, "") + "\nimport ia, * as ib from 'a'; import { c as id, 'e' as ie } from \"b\" with { type: 'json' }; import 'c'; export * from 'd'; export * as ig from 'e'; export { h, i as default } from 'f'; export { ia as ja }; export let m = 0; m += 1; ++m; m--; m = 2; ({ m } = { m: 3 }); [m] = [4]; export function g2(p = 1, { q = 2 } = {}) { let m = p; return m; } export class C2 { m = 1; } export const { r1, s1: [t1] } = {}, u1 = async () => await m, k2 = new Function('a', 'return import(a)'); import.meta.url;";
const esm = (code) => {
  begin(code);
  sources = []; calls = []; callees = []; hasDefault = false;
  try {
    esmScanFailed = tokens() || esmPass();
    return esmScanFailed ? null : { sources, hasDefault, calls, callees };
  } finally {
    done();
    sources = calls = callees = null;
    opens.length = 0;
  }
};

/** Why the last esmScan gave up (0: it did not), for tests. */
export let esmScanFailed = 0;

/**
 * An ES module's syntax as webpod_esm's rewrite takes it, or null where the scan cannot tell (the caller parses):
 * sources: [start, end, specifier, attributes (undefined without), end of its with { ... } (-1 without)] of each import
 * and export from, in order; hasDefault; calls: [start, start of the first argument, its end] of each import(...);
 * callees: [start, end] of each Function called or constructed.
 */
export function esmScan(code) {
  if (!warmed && code.length >= WARM_MIN) warm();
  return esm(code);
}

// ---- require(esm)'s modules: what webpod_esm's syncModule makes of an ES module (a function, impl-esm.js), from
// the same tokens instead of acorn's AST: besides esmScan's, its import and export declarations (what they bind and
// export, their text to remove or replace), its import.meta and the assignments to the names it exports (each in
// __wp_touch()). Where it is not sure, it gives up (null) and the caller parses: a top-level await (or yield, return), a
// name with an escape in an import or an export (or a \u{...} at a name's start), a destructuring pattern it cannot read
// exported or assigned to an exported name (a member's target), a shorthand's default outside a pattern, a name exported
// or imported twice, an import of a name declared, an export of a name not declared at the top level (nor imported), an
// expression whose end it cannot tell, an exported name in parentheses assigned or one assigned or bound in a parameter
// list's or a binding pattern's default, a for (x of / in...) of an exported name whose body is no block, or
// whose target it cannot read. ----
let syEdits = null, syMetas = null, syImports = null, syLocals = null, syIndirect = null, syStars = null, syDeclared = null, syListed = null;
let syNamed = false, sySi = 0, syDecl = E8;
// Names followed by an assignment ([token, form: 1 =, 2 op=, 3 x++, 4 ++x, 5 cannot tell]), and the ] or } of a
// destructuring assignment.
const syCands = [], syPats = [];
// Names the pass does not wrap where an assignment to them could be one (inside a parameter list's or a binding
// pattern's defaults, or a target in parentheses): an exported one's makes it give up (acorn's AST tells).
const syMaybe = [];
let syInPat = E8;
// for (target of / in ...) loops that are no declaration's: [the target's first token, its last, the body's first].
const syLoops = [];
/** A name token's text, or null (it has an escape). */
const nameText = (t) => { const s = src.slice(st[t], en[t]); return s.indexOf("\\") < 0 ? s : null; };
/** A name's escapes (\\u0061, \\u{61}) decoded. */
const cooked = (s) => s.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})/g, (_, a, b) => String.fromCodePoint(parseInt(a ?? b, 16)));
/** An import's or an export's name: a name's or a string's, or null. */
const moduleName = (t) => (ty[t] === NAME ? nameText(t) : ty[t] === STR ? strValue(t) : null);
/** Removed text keeps its line breaks (syncModule's blank). */
const blank = (s, e) => { syEdits.push([s, e, src.slice(s, e).replace(/[^\n]/g, "")]); };
/** A statement's last token z, or the ; after it. */
const semi = (z) => (isP(z + 1, SEMI) ? z + 1 : z);
/** After the specifier at token q: the } of its with { ... }, or q. */
const withEnd = (q) => (is(q + 1, "with") && isP(q + 2, LBRACE) ? mt[q + 2] : q);
/** The index in sources of the specifier at token q (esmPass's, in the same order), or -1. */
const take = (q) => (sySi < sources.length && sources[sySi][0] === st[q] ? sySi++ : -1);
/** Whether a name at token t is a key in an object's or a class's body (a method's, a field's, a shorthand's). */
const keyAt = (t) => {
  if (isP(t + 1, COLON)) return true;
  const o = opens.length ? opens[opens.length - 1] : -1;
  return o >= 0 && isP(o, LBRACE) && (kind[o] === B_OBJECT || kind[o] === B_CLASS) && keyStart(t - 1);
};
/** Whether the ( at token o is a function's parameters (or a catch's). */
const paramsAt = (o) => { const z = mt[o] + 1; return isP(z, ARROW) || (isP(z, LBRACE) && kind[z] === B_FN) || is(o - 1, "catch"); };
/** Whether the object's and array's brackets open at a token are a pattern's: a parameter's, or one assigned. */
const inPattern = () => {
  for (let i = opens.length - 1; i >= 0; i--) {
    const o = opens[i];
    if (isP(o, LBRACK) ? regexAfter(o - 1) === 0 : !(isP(o, LBRACE) && kind[o] === B_OBJECT)) return isP(o, LPAREN) && paramsAt(o);
    if (isP(mt[o] + 1, ASSIGN)) return true;
  }
  return false;
};
/** Whether token t, before a line break, wants an operand after it (no semicolon inserted there). */
const wantsOperand = (t) => {
  if (ty[t] === PUNC) { const p = pc[t]; return !(p === RPAREN || p === RBRACK || p === RBRACE || p === INC || p === DEC || p === SEMI); }
  return ty[t] === NAME && !dotted(t) && (is(t, "typeof") || is(t, "void") || is(t, "delete") || is(t, "new") || is(t, "in") || is(t, "instanceof") || is(t, "await"));
};
/** An assignment expression's last token from j (exprEnd's, but a line break after an operator does not end it), or -1. */
const assignEnd = (j) => {
  let q = j, cond = 0, last = -1;
  while (q < k) {
    const y = ty[q];
    if (y === PUNC) {
      const p = pc[q];
      if (p === SEMI || p === RPAREN || p === RBRACK || p === RBRACE || p === COMMA) break;
      if (p === QUEST) cond++;
      else if (p === COLON) { if (!cond) break; cond--; }
    }
    if (q > j && nl[q] && !goesOn(q) && !wantsOperand(last)) break;
    if (y === PUNC && (pc[q] === LPAREN || pc[q] === LBRACK || pc[q] === LBRACE)) { last = mt[q]; q = last + 1; continue; }
    if (y === TPL) { if (kind[q] === T_MIDDLE || kind[q] === T_TAIL) break; if (kind[q] === T_HEAD) { last = mt[q]; q = last + 1; continue; } }
    last = q;
    q++;
  }
  return last;
};
/** Whether an op= token is an assignment's (not == != <= >= ===, !==). */
const compound = (t) => {
  const len = en[t] - st[t], c = src.charCodeAt(st[t]);
  return len >= 2 && src.charCodeAt(en[t] - 1) === 61 && c !== 61 && c !== 33 && !(len === 2 && (c === 60 || c === 62));
};
/** Whether the function or class at token t starts a statement (a declaration), not an expression. */
const statementAt = (t) => {
  if (t > 0 && is(t - 1, "async") && !nl[t]) t--;
  if (t === 0) return true;
  const b = t - 1;
  return isP(b, SEMI) || isP(b, RBRACE) || is(b, "export") || is(b, "default") || (nl[t] === 1 && !wantsOperand(b));
};
/** Whether a name at token t is followed by what makes it a member access's or a call's object. */
const member = (t) => isP(t + 1, DOT) || isP(t + 1, QDOT) || isP(t + 1, LBRACK) || isP(t + 1, LPAREN) || ty[t + 1] === TPL;
/** The names a destructuring pattern from token q ({ or [) binds, to out; whether it could tell. */
const patternNames = (q, out) => {
  const z = mt[q], object = isP(q, LBRACE);
  for (let a = q + 1; a < z; ) {
    if (isP(a, COMMA)) { a++; continue; }
    let target = a;
    if (isP(a, DOTS)) target = a + 1;
    else if (object) {
      // key: target, [key]: target, or a name alone
      const key = isP(a, LBRACK) ? mt[a] : a;
      if (isP(key + 1, COLON)) target = key + 2;
      else if (ty[a] !== NAME) return false;
    }
    if (ty[target] === NAME) {
      const nm = nameText(target);
      if (nm === null) return false;
      out.push(nm);
      a = target + 1;
    } else if (isP(target, LBRACE) || isP(target, LBRACK)) {
      if (!patternNames(target, out)) return false;
      a = mt[target] + 1;
    } else return false;
    if (isP(a, ASSIGN)) { const e = assignEnd(a + 1); if (e < 0) return false; a = e + 1; }
    if (isP(a, COMMA)) a++;
    else if (a !== z) return false;
  }
  return true;
};
/**
 * The declarators from token q (after var, let or const): each one's name marked (syDecl: no assignment), a pattern's
 * tokens too; top: at the top level (their names declared); out: their names (an export's). The token after them, or -1.
 */
const declarators = (q, top, out) => {
  for (;;) {
    if (ty[q] === NAME) {
      syDecl[q] = 1;
      if (top || out) { const nm = nameText(q); if (nm === null) return -1; if (top) syDeclared.push(nm); if (out) out.push(nm); }
      q++;
    } else if (isP(q, LBRACE) || isP(q, LBRACK)) {
      syDecl.fill(1, q, mt[q] + 1);
      syInPat.fill(1, q, mt[q] + 1);
      if (top || out) {
        // Not told: a name exported from it would be acorn's to tell.
        const names = [];
        if (patternNames(q, names)) { if (top) syDeclared.push(...names); if (out) out.push(...names); } else if (out) return -1;
      }
      q = mt[q] + 1;
    } else return -1;
    if (isP(q, ASSIGN)) { const e = assignEnd(q + 1); if (e < 0) return -1; q = e + 1; }
    if (!isP(q, COMMA)) return q;
    q++;
  }
};
/** import ... from "x" at token t: its bindings, its text removed. Its last token, or -1. */
const importDecl = (t) => {
  let q = t + 1;
  const names = [];
  if (ty[q] !== STR) {
    if (ty[q] === NAME) {
      const l = nameText(q);
      if (l === null) return -1;
      names.push([l, "default"]);
      q++;
      if (isP(q, COMMA)) { q++; if (!isP(q, STAR) && !isP(q, LBRACE)) return -1; }
    }
    if (isP(q, STAR)) {
      if (!is(q + 1, "as") || ty[q + 2] !== NAME) return -1;
      const l = nameText(q + 2);
      if (l === null) return -1;
      names.push([l, "*"]);
      q += 3;
    } else if (isP(q, LBRACE)) {
      const rb = mt[q];
      for (let a = q + 1; a < rb; ) {
        const imported = moduleName(a);
        if (imported === null) return -1;
        let l = imported, z = a + 1;
        if (is(z, "as")) { if (ty[z + 1] !== NAME || (l = nameText(z + 1)) === null) return -1; z += 2; }
        else if (ty[a] !== NAME) return -1;
        names.push([l, imported]);
        a = z;
        if (isP(a, COMMA)) a++;
        else if (a !== rb) return -1;
      }
      q = rb + 1;
    }
    if (!is(q, "from")) return -1;
    q++;
  }
  const i = take(q);
  if (i < 0) return -1;
  for (const [l, imported] of names) syImports.push([l, i, imported]);
  const z = semi(withEnd(q));
  blank(st[t], en[z]);
  return z;
};
/** Whether the expression from token a to z is an anonymous function's or class's (in parentheses too); -1: cannot tell. */
const anonymousFn = (a, z) => {
  unparen(a, z);
  a = ra; z = rz;
  if (is(a, "async") && !nl[a + 1] && ((ty[a + 1] === NAME && isP(a + 2, ARROW)) || (isP(a + 1, LPAREN) && isP(mt[a + 1] + 1, ARROW)))) return 1;
  if ((ty[a] === NAME && isP(a + 1, ARROW)) || (isP(a, LPAREN) && isP(mt[a] + 1, ARROW))) return 1;
  const f = is(a, "async") && is(a + 1, "function") && !nl[a + 1] ? a + 1 : a;
  if (is(f, "function")) {
    if (fnEnd(f) !== z) return -1;
    let x = f + 1;
    if (isP(x, STAR)) x++;
    return isP(x, LPAREN) ? 1 : 0;
  }
  if (is(a, "class")) {
    if (classEnd(a) !== z) return -1;
    return ty[a + 1] !== NAME || is(a + 1, "extends") ? 1 : 0;
  }
  return 0;
};
/** export default at token t (default at t + 1). The token the pass goes on after, or -1. */
const exportDefault = (t) => {
  const d = t + 2, f = is(d, "async") && is(d + 1, "function") && !nl[d + 1] ? d + 1 : d;
  if (is(f, "function") || is(d, "class")) {
    // A declaration: a hoisted function, or a class, named; without a name, __wp_default.
    let x = d + 1;
    if (is(f, "function")) { x = f + 1; if (isP(x, STAR)) x++; }
    blank(st[t], st[d]);
    if (ty[x] === NAME && !(is(d, "class") && is(x, "extends"))) {
      const nm = nameText(x);
      if (nm === null) return -1;
      syLocals.push(["default", nm]);
      return t + 1;
    }
    syLocals.push(["default", "__wp_default"]);
    syEdits.push([en[x - 1], en[x - 1], " __wp_default "]);
    if (is(f, "function")) syNamed = true;
    else { const e = classEnd(d); if (e < 0) return -1; syEdits.push([en[e], en[e], ";__wp_named(__wp_default);"]); }
    return t + 1;
  }
  // An expression: const __wp_default = (...), from export default to its end (its parentheses in).
  const e = assignEnd(d), anonymous = e < 0 ? -1 : anonymousFn(d, e);
  if (anonymous < 0) return -1;
  syLocals.push(["default", "__wp_default"]);
  syEdits.push([st[t], en[t + 1], "const __wp_default = ("], [en[e], en[e], ");" + (anonymous ? "__wp_named(__wp_default);" : "")]);
  return t + 1;
};
/** export ... at token t (at the top level). The token the pass goes on after, or -1. */
const exportDecl = (t) => {
  const q = t + 1;
  if (is(q, "default")) return exportDefault(t);
  if (isP(q, STAR)) {
    // export * from "x"; export * as a from "x"
    let r = q + 1, name = null;
    if (is(r, "as")) { if ((name = moduleName(r + 1)) === null) return -1; r += 2; }
    if (!is(r, "from")) return -1;
    const i = take(r + 1);
    if (i < 0) return -1;
    if (name === null) syStars.push(i); else syIndirect.push([name, i, "*"]);
    const z = semi(withEnd(r + 1));
    blank(st[t], en[z]);
    return z;
  }
  if (isP(q, LBRACE)) {
    // export { a, b as c, d as "e" } [from "x"]
    const rb = mt[q], from = is(rb + 1, "from"), list = [];
    for (let a = q + 1; a < rb; ) {
      const local = moduleName(a);
      if (local === null || (ty[a] === STR && !from)) return -1;
      let exported = local, z = a + 1;
      if (is(z, "as")) { if ((exported = moduleName(z + 1)) === null) return -1; z += 2; }
      list.push([exported, local]);
      a = z;
      if (isP(a, COMMA)) a++;
      else if (a !== rb) return -1;
    }
    let z = rb;
    if (from) {
      const i = take(rb + 2);
      if (i < 0) return -1;
      for (const [e, l] of list) syIndirect.push([e, i, l]);
      z = withEnd(rb + 2);
    } else for (const [e, l] of list) { syLocals.push([e, l]); syListed.push(l); }
    z = semi(z);
    blank(st[t], en[z]);
    return z;
  }
  // export var / let / const ..., export [async] function [*] f, export class C: export removed.
  const names = [];
  let next = t;
  if (is(q, "var") || is(q, "let") || is(q, "const")) {
    if (declarators(q + 1, true, names) < 0) return -1;
    next = q;
  } else {
    const f = is(q, "async") && is(q + 1, "function") && !nl[q + 1] ? q + 1 : q;
    let x = f + 1;
    if (is(f, "function")) { if (isP(x, STAR)) x++; } else if (!is(f, "class")) return -1;
    const nm = ty[x] === NAME ? nameText(x) : null;
    if (nm === null) return -1;
    names.push(nm);
  }
  for (const nm of names) syLocals.push([nm, nm]);
  blank(st[t], st[q]);
  return next;
};
/** The pass over the tokens (after esmPass's); 0, or why not. */
const syncPass = () => {
  opens.length = 0; syCands.length = 0; syPats.length = 0; syMaybe.length = 0; syLoops.length = 0;
  syDecl = new Uint8Array(k); syInPat = new Uint8Array(k);
  // Function bodies open ({ of B_FN); the last token of the async arrows' expression bodies outside any.
  let fnDepth = 0, conciseEnd = -1;
  for (let t = 0; t < k; t++) {
    const y = ty[t];
    if (y === PUNC) {
      const p = pc[t];
      if (p === LPAREN || p === LBRACK || p === LBRACE) { opens.push(t); if (p === LBRACE && kind[t] === B_FN) fnDepth++; continue; }
      if (p === RPAREN || p === RBRACK || p === RBRACE) {
        const o = opens.pop();
        if (p === RBRACE && kind[o] === B_FN) fnDepth--;
        // (x) = 1, (x)++, ++(x): a name in parentheses assigned.
        if (p === RPAREN) {
          let a = o + 1, z = t - 1;
          while (a < z && isP(a, LPAREN) && mt[a] === z) { a++; z--; }
          if (a === z && ty[a] === NAME && (isP(t + 1, ASSIGN) || (ty[t + 1] === PUNC && pc[t + 1] === OP && compound(t + 1)) || ((isP(t + 1, INC) || isP(t + 1, DEC)) && !nl[t + 1]) || isP(o - 1, INC) || isP(o - 1, DEC))) syMaybe.push(a);
        }
        // ] = or } =: a destructuring assignment, but a declaration's or a parameter's default (and a[i] =, a member's).
        if (p !== RPAREN && isP(t + 1, ASSIGN) && !syDecl[t] && !(p === RBRACK && regexAfter(o - 1) === 0)) {
          const x = opens.length ? opens[opens.length - 1] : -1;
          if (!(isP(x, LPAREN) && paramsAt(x))) syPats.push(t);
        }
        continue;
      }
      if (p === ARROW && !fnDepth && !isP(t + 1, LBRACE)) {
        let async = false;
        if (isP(t - 1, RPAREN)) { const o = mt[t - 1]; async = o > 0 && is(o - 1, "async") && !nl[o] && !dotted(o - 1); }
        else if (ty[t - 1] === NAME) async = t > 1 && is(t - 2, "async") && !nl[t - 1] && !dotted(t - 2);
        if (async) { const e = assignEnd(t + 1); if (e < 0) return 50; if (e > conciseEnd) conciseEnd = e; }
      }
      continue;
    }
    if (y === TPL) { if (kind[t] === T_HEAD) opens.push(t); else if (kind[t] === T_TAIL) opens.pop(); continue; }
    if (y !== NAME || dotted(t)) continue;
    const len = en[t] - st[t], c = src.charCodeAt(st[t]), depth = opens.length;
    // \u{...} at a name's start: the tokens' name ends before its {.
    if (c === 92 && src.charCodeAt(st[t] + 2) === 123) return 61;
    if (len === 6 && c === 105 && is(t, "import")) {
      if (isP(t + 1, DOT)) { if (is(t + 2, "meta")) { syMetas.push([st[t], en[t + 2], "__wp_meta"]); t += 2; } continue; }
      if (depth || isP(t + 1, LPAREN)) continue;
      const z = importDecl(t);
      if (z < 0) return 51;
      t = z;
      continue;
    }
    if (len === 6 && c === 101 && !depth && is(t, "export")) {
      const z = exportDecl(t);
      if (z < 0) return 53;
      t = z;
      continue;
    }
    if ((len === 3 && ((c === 118 && is(t, "var")) || (c === 108 && is(t, "let")))) || (len === 5 && c === 99 && is(t, "const"))) {
      if (keyAt(t) || isP(t + 1, LPAREN)) continue;
      if (declarators(t + 1, !depth, null) < 0) return 54;
      continue;
    }
    if ((len === 8 && c === 102 && is(t, "function")) || (len === 5 && c === 99 && is(t, "class"))) {
      if (depth || keyAt(t) || !statementAt(t)) continue;
      let x = t + 1;
      if (isP(x, STAR)) x++;
      if (ty[x] === NAME && !is(x, "extends")) { const nm = nameText(x); if (nm === null) return 55; syDeclared.push(nm); }
      continue;
    }
    if (len === 3 && c === 102 && is(t, "for") && !keyAt(t)) {
      // for [await] (target of / in ...): the head's of or in at its top (none before a ;: a for (;;)).
      const h = is(t + 1, "await") ? t + 2 : t + 1, a = h + 1;
      if (isP(h, LPAREN) && !(is(a, "var") || is(a, "let") || is(a, "const"))) {
        for (let q = a + 1; q < mt[h]; q++) {
          if (ty[q] === PUNC && (pc[q] === LPAREN || pc[q] === LBRACK || pc[q] === LBRACE)) { q = mt[q]; continue; }
          if (ty[q] === TPL && kind[q] === T_HEAD) { q = mt[q]; continue; }
          if (isP(q, SEMI)) break;
          if ((is(q, "of") || is(q, "in")) && !dotted(q)) { syLoops.push(a, q - 1, mt[h] + 1); break; }
        }
      }
      continue;
    }
    if ((len === 5 && ((c === 97 && is(t, "await")) || (c === 121 && is(t, "yield")))) || (len === 6 && c === 114 && is(t, "return"))) {
      if (fnDepth || keyAt(t) || (c === 97 && t <= conciseEnd)) continue;
      return 56;
    }
    // An assignment (or update) of a name: an exported one's is wrapped (once all exports are known, below).
    const x = t + 1;
    let form = 0;
    if (isP(x, ASSIGN)) form = 1;
    else if (ty[x] === PUNC && pc[x] === OP && compound(x)) form = 2;
    else if ((isP(x, INC) || isP(x, DEC)) && !nl[x]) form = 3;
    else if ((isP(t - 1, INC) || isP(t - 1, DEC)) && !member(t)) form = nl[t] ? 5 : 4;
    if (!form) continue;
    // In a declaration's pattern: its defaults' assignments are not told from its bindings'.
    if (syDecl[t]) { if (syInPat[t]) syMaybe.push(t); continue; }
    if (form === 1) {
      // Not a parameter's default, a class field's, a pattern's default (an assigned pattern's assignment: syPats); a
      // shorthand's not in a pattern: cannot tell.
      const o = depth ? opens[depth - 1] : -1;
      if (isP(o, LPAREN) && paramsAt(o)) { syMaybe.push(t); continue; }
      if (isP(o, LBRACE) && kind[o] === B_CLASS && keyStart(t - 1)) continue;
      if ((isP(o, LBRACE) && kind[o] === B_OBJECT) || isP(o, LBRACK)) {
        if (inPattern()) { syMaybe.push(t); continue; }
        if (isP(o, LBRACE) && keyStart(t - 1)) form = 5;
      }
    }
    syCands.push(t, form);
  }
  // The exports: once each, a local one's name declared at the top level (or imported); the imports: once each, none
  // declared.
  const declared = new Set(syDeclared), imported = new Set(), names = new Set();
  for (const [l] of syImports) { if (imported.has(l) || declared.has(l)) return 57; imported.add(l); }
  for (const l of syListed) if (!declared.has(l) && !imported.has(l)) return 58;
  for (const [e] of syLocals) { if (names.has(e)) return 59; names.add(e); }
  for (const [e] of syIndirect) { if (names.has(e)) return 59; names.add(e); }
  // Assignments to the names exported: __wp_touch(...) around them.
  const exported = new Set();
  for (const [, l] of syLocals) exported.add(l);
  const touches = [];
  for (const t of syPats) {
    // ({ a, b: [c] } = x), [a, b] = x: its targets (all names), else (a member's) any name in it.
    const o = mt[t], targets = [];
    if (patternNames(o, targets)) { if (!targets.some((nm) => exported.has(nm))) continue; }
    else {
      let any = false;
      for (let a = o + 1; a < t; a++) {
        if (ty[a] !== NAME || dotted(a) || isP(a + 1, COLON)) continue;
        const nm = src.slice(st[a], en[a]);
        if (exported.has(nm.indexOf("\\") < 0 ? nm : cooked(nm))) any = true;
      }
      if (!any) continue;
      return 60;
    }
    const z = assignEnd(t + 2);
    if (z < 0) return 60;
    touches.push([st[o], st[o], "__wp_touch("], [en[z], en[z], ")"]);
  }
  for (let i = 0; i < syCands.length; i += 2) {
    const t = syCands[i], form = syCands[i + 1], nm = src.slice(st[t], en[t]);
    if (!exported.has(nm.indexOf("\\") < 0 ? nm : cooked(nm))) continue;
    if (form === 5) return 62;
    let s = st[t], e;
    if (form === 3) e = en[t + 1];
    else if (form === 4) { s = st[t - 1]; e = en[t]; }
    else { const z = assignEnd(t + 2); if (z < 0) return 63; e = en[z]; }
    touches.push([s, s, "__wp_touch("], [e, e, ")"]);
  }
  for (const t of syMaybe) {
    const nm = src.slice(st[t], en[t]);
    if (exported.has(nm.indexOf("\\") < 0 ? nm : cooked(nm))) return 64;
  }
  // A for (x of / in ...) of an exported name: the facades updated at each turn, at its block's start (another body:
  // acorn's AST wraps it). Its target: a name (in parentheses too), a pattern of names, a member's (no binding); else,
  // an exported name in it: acorn's to tell.
  const isExported = (a) => { const nm = src.slice(st[a], en[a]); return exported.has(nm.indexOf("\\") < 0 ? nm : cooked(nm)); };
  for (let i = 0; i < syLoops.length; i += 3) {
    unparen(syLoops[i], syLoops[i + 1]);
    const a = ra, z = rz, body = syLoops[i + 2], targets = [];
    let hit;
    if (a === z && ty[a] === NAME) hit = isExported(a);
    else if ((isP(a, LBRACE) || isP(a, LBRACK)) && mt[a] === z && patternNames(a, targets)) hit = targets.some((nm) => exported.has(nm));
    else if ((ty[z] === NAME && dotted(z)) || (ty[z] === PRIV && dotted(z)) || (isP(z, RBRACK) && regexAfter(mt[z] - 1) === 0)) hit = false;
    else {
      for (let q = a; q <= z; q++) if (ty[q] === NAME && !dotted(q) && isExported(q)) return 65;
      hit = false;
    }
    if (!hit) continue;
    if (!isP(body, LBRACE)) return 65;
    touches.push([en[body], en[body], "__wp_touch();"]);
  }
  for (const x of syMetas) syEdits.push(x);
  for (const x of touches) syEdits.push(x);
  return 0;
};
const syncEsm = (code) => {
  begin(code);
  sources = []; calls = []; callees = []; hasDefault = false;
  syEdits = []; syMetas = []; syImports = []; syLocals = []; syIndirect = []; syStars = []; syDeclared = []; syListed = []; syNamed = false; sySi = 0;
  try {
    esmScanFailed = tokens() || esmPass() || syncPass();
    return esmScanFailed ? null : { sources, calls, callees, imports: syImports, locals: syLocals, indirect: syIndirect, stars: syStars, edits: syEdits, namedLater: syNamed };
  } finally {
    done();
    sources = calls = callees = null;
    syEdits = syMetas = syImports = syLocals = syIndirect = syStars = syDeclared = syListed = null;
    syDecl = E8; syInPat = E8;
    opens.length = 0; syCands.length = 0; syPats.length = 0; syMaybe.length = 0; syLoops.length = 0;
  }
};

/**
 * An ES module's syntax as webpod_esm's syncModule takes it, or null where the scan cannot tell (the caller parses):
 * esmScan's sources, calls and callees; imports: [local, source index, imported name ("default", "*" or a name)];
 * locals: [exported name, local name] (an anonymous default's: __wp_default); indirect: [exported name, source index,
 * name there ("*": the namespace)]; stars: the source indexes of export * from; edits: [start, end, text] (the import and
 * export declarations removed, export default's forms, import.meta, __wp_touch around assignments to the names exported);
 * namedLater: an anonymous default function to name once instantiated. No top-level await (the scan gives up).
 */
export function esmSyncScan(code) {
  if (!warmed && code.length >= WARM_MIN) warm();
  return syncEsm(code);
}
