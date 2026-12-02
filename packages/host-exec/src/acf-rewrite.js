// I3: the await rewrite of AsyncLocalStorage across await (impl-acf.js, after R2's prototype). V8 carries the
// continuation-preserved embedder data (node's AsyncContextFrame) into every promise reaction; this realm has no such
// hook, and an async function resumed from an await is no call of then(). So the source says it itself, as V8 does:
// the frame is the one of the await, taken once its operand is evaluated (an enterWith there counts), and set again
// when the function resumes. __wp_f holds it while the await is pending, __wp_acf.n (none) otherwise:
//   await x            ->  __wp_acf.v(await __wp_acf.t((x), __wp_f = __wp_acf.c()), __wp_f = __wp_acf.k(__wp_f))
//                          (t: a thenable's then() called in the frame; x in parentheses of its own: await (a, b); a
//                          space before t: await[a], minified; k: the frame set again, none returned)
//   catch / finally    ->  their block starts with __wp_f = __wp_acf.k(__wp_f): the frame of an await that threw (it
//                          set nothing), not touched after a throw of the function's own code
//   for await (h of y) s  ->  { for await (h of __wp_acf.v((y), __wp_f = __wp_acf.c())) { __wp_f = __wp_acf.k(__wp_f);
//                          try { s } finally { __wp_f = __wp_acf.c(); } } __wp_f = __wp_acf.k(__wp_f); }: the frame of
//                          each of the loop's own awaits (next(), return()), at the end of the body before it
//   async (x) => e     ->  async (x) => { var __wp_f = __wp_acf.n; return (e); }
// and each async function with an await starts with var __wp_f = __wp_acf.n (a module with top-level await: at its
// start). An async generator's yield is left as it is: it resumes in the frame of the next() that resumes it, as in
// node. No microtask more than before: the order of execution stays the same. An eval("...") whose string has an
// await is rewritten too (webpack's eval devtools put the modules there). Also used at build time on node's lib.
export const ACF_HINT = /\bawait\b/;
// The version of the rewrite's cache (impl-acf.js): its fingerprint, which scripts/build.mjs puts here
// (scripts/rewrite-fingerprint.mjs: this file, acf-scan.js, acorn-scopes.js, impl-acf.js's marked parts, node's acorn).
export const ACF_VERSION = "__ACF_FINGERPRINT__";
// What the rewrite inserts (acf-scan.js inserts the same, at the same places).
export const ACF_TEXT = {
  v: "__wp_acf.v(", vc: ", __wp_f = __wp_acf.k(__wp_f))", t: " __wp_acf.t((", tc: "), __wp_f = __wp_acf.c())", k: " __wp_f = __wp_acf.k(__wp_f);",
  forOpen: "{ ", forClose: " __wp_f = __wp_acf.k(__wp_f); }", forRight: "__wp_acf.v((",
  forBody: "{ __wp_f = __wp_acf.k(__wp_f); try ", forBodyClose: " finally { __wp_f = __wp_acf.c(); } }",
  program: "var __wp_f = __wp_acf.n;", block: " var __wp_f = __wp_acf.n;", conciseOpen: " { var __wp_f = __wp_acf.n; return (", conciseClose: "); }",
};
const T = ACF_TEXT;

/**
 * Insertions, grouped into edits. open/close(at, text, outer): at one place, what closes comes before what opens; of
 * what opens, the outer first (a function's), then in the order they were made (outer before inner); of what closes,
 * the inner first (the later made). only: an insertion kept only where kept(only) says so (edits(kept)).
 */
export class AcfInsertions {
  ins = [];
  replaced = [];
  open(at, t, outer = false, only) { this.ins.push({ at, t, open: true, outer, i: this.ins.length, only }); }
  close(at, t, outer = false) { this.ins.push({ at, t, open: false, outer, i: this.ins.length }); }
  replace(s, e, t) { this.replaced.push([s, e, t]); }
  /** The edits, by start (an insertion before a replacement that starts where it is). */
  edits(kept) {
    const byPlace = new Map();
    for (const x of this.ins) { if (x.only && !kept(x.only)) continue; const l = byPlace.get(x.at); if (l) l.push(x); else byPlace.set(x.at, [x]); }
    const rank = (x) => (x.open ? 1e9 + (x.outer ? -1e8 : x.i) : x.outer ? 1e8 : -x.i);
    const edits = [...this.replaced];
    for (const [at, l] of byPlace) edits.push([at, at, l.sort((p, q) => rank(p) - rank(q)).map((x) => x.t).join("")]);
    return edits.sort(byStart);
  }
}
const byStart = (a, b) => a[0] - b[0] || a[1] - b[1];

/** A function body's var __wp_f, after its directive prologue (a directive without its semicolon gets one). */
export const acfBodyStart = (src, prologueEnd, bodyStart) => (prologueEnd >= 0 ? [prologueEnd, (src[prologueEnd - 1] !== ";" ? ";" : "") + T.block] : [bodyStart + 1, T.block]);

/**
 * An eval("...") string's replacement: code (rewritten) as a string literal, on one line as the one it replaces (no
 * line terminator, U+2028 and U+2029 included); undefined for a literal over more than one line (a line continuation).
 */
export const acfEvalString = (literal, code) => (/[\n\r\u2028\u2029]/.test(literal) ? undefined : JSON.stringify(code).replace(/[\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16)));

/**
 * The edits ([start, end, text]: insertions, one per place, and replacements, none overlapping, by start) for src,
 * whose ESTree (acorn) is ast; no text and no replaced range has a line terminator. parse(code) parses an eval string
 * (a script); without it eval strings are left as they are. topLevel: false leaves a module's top-level awaits (and
 * for await) alone: the caller rewrites them (webpod_esm's synchronous graphs, yields), its __wp_f and top-level
 * catch / finally are still these.
 */
export function acfEdits(src, ast, parse, { topLevel = true } = {}) {
  const b = new AcfInsertions();
  const prologueEnd = (body) => { let at = -1; for (const s of body) { if (s.type === "ExpressionStatement" && s.directive !== undefined) at = s.end; else break; } return at; };
  const uses = new Set();
  // Where the words the walk acts on are (await, for await's too, catch, finally, eval: keywords have no escapes): a
  // subtree with none of them has nothing to rewrite and is not walked, most of a big module's tree.
  const words = [];
  for (const m of src.matchAll(/\b(?:await|catch|finally|eval)\b/g)) words.push(m.index);
  const any = (s, e) => {
    let lo = 0, hi = words.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (words[mid] < s) lo = mid + 1; else hi = mid; }
    return lo < words.length && words[lo] < e;
  };
  // fn: the nearest function (or the Program, a module's top-level await); labeled: a for await under labels.
  const visit = (n, fn, parent) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) { for (const x of n) visit(x, fn, parent); return; }
    if (typeof n.type !== "string" || !any(n.start, n.end)) return;
    const inner = n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression" ? n : fn;
    const asyncFn = fn && (fn.async || fn.type === "Program");
    // A module's top level when the caller rewrites its awaits (topLevel: false).
    const callers = fn?.type === "Program" && !topLevel;
    switch (n.type) {
      case "AwaitExpression":
        if (asyncFn) {
          uses.add(fn);
          // What closes at one place goes inner first, the later pushed (the operand's before the await's).
          if (!callers) { b.open(n.start, T.v); b.close(n.end, T.vc); b.open(n.argument.start, T.t); b.close(n.argument.end, T.tc); }
        }
        break;
      case "ForOfStatement":
        if (n.await && asyncFn && !callers) {
          uses.add(fn);
          const outer = parent?.type === "LabeledStatement" ? labeledRoot(parent) : n;
          b.open(outer.start, T.forOpen); b.close(outer.end, T.forClose);
          b.open(n.right.start, T.forRight); b.close(n.right.end, T.tc);
          const block = n.body.type === "BlockStatement";
          b.open(n.body.start, T.forBody + (block ? "" : "{ ")); b.close(n.body.end, (block ? "" : " }") + T.forBodyClose);
        }
        break;
      // Only in a function with an await (uses, at the end).
      case "CatchClause":
        if (asyncFn) b.open(n.body.start + 1, T.k, false, fn);
        break;
      case "TryStatement":
        if (asyncFn && n.finalizer) b.open(n.finalizer.start + 1, T.k, false, fn);
        break;
      case "CallExpression":
        if (parse && n.callee.type === "Identifier" && n.callee.name === "eval" && n.arguments[0]?.type === "Literal" && typeof n.arguments[0].value === "string" && ACF_HINT.test(n.arguments[0].value)) {
          const a = n.arguments[0];
          try {
            const code = a.value, sub = parse(code);
            const e = acfEdits(code, sub, parse);
            const text = e.length ? acfEvalString(src.slice(a.start, a.end), applyEdits(code, e)) : undefined;
            if (text !== undefined) b.replace(a.start, a.end, text);
          } catch {}
          visit(n.callee, inner, n);
          for (const x of n.arguments.slice(1)) visit(x, inner, n);
          return;
        }
        break;
    }
    for (const k in n) {
      if (k === "type" || k === "start" || k === "end" || k === "loc" || k === "range") continue;
      const v = n[k];
      if (v && typeof v === "object") visit(v, inner, n);
    }
  };
  const labeledRoot = (l) => { while (l.parentLabel) l = l.parentLabel; return l; };
  // LabeledStatements whose body is another one: the outermost wraps (a label must stay on its loop).
  const markLabels = (n, parentLabel) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) { for (const x of n) markLabels(x, undefined); return; }
    if (n.type === "LabeledStatement") { if (parentLabel) n.parentLabel = parentLabel; markLabels(n.body, n); }
    for (const k in n) if (k !== "body" || n.type !== "LabeledStatement") { const v = n[k]; if (v && typeof v === "object" && k !== "parentLabel") markLabels(v, undefined); }
  };
  if (/\bfor\s+await\b/.test(src)) markLabels(ast, undefined);
  // topLevel: false, a module whose top-level awaits the caller rewrites itself (webpod_esm's synchronous graphs).
  visit(ast.body, ast.sourceType === "module" ? ast : null, ast);
  for (const f of uses) {
    // A module: after its hashbang line.
    if (f.type === "Program") { b.open(src.startsWith("#!") ? (src.indexOf("\n") + 1 || src.length) : 0, T.program, true); continue; }
    // An expression body: from after the arrow (its parentheses, outside the body's range, are inside the return).
    if (f.body.type !== "BlockStatement") { b.open(src.lastIndexOf("=>", f.body.start) + 2, T.conciseOpen, true); b.close(f.end, T.conciseClose, true); continue; }
    const [at, t] = acfBodyStart(src, prologueEnd(f.body.body), f.body.start);
    b.open(at, t, true);
  }
  return b.edits((fn) => uses.has(fn));
}

/** Applies edits that do not overlap (an insertion at the start of a replaced range goes before it), in one pass. */
export function applyEdits(src, edits) {
  const sorted = [...edits].sort(byStart);
  const parts = [];
  let at = 0;
  for (const [s, e, t] of sorted) { parts.push(src.slice(at, s), t); at = e; }
  parts.push(src.slice(at));
  return parts.join("");
}
