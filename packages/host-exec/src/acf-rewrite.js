// I3: the await rewrite of AsyncLocalStorage across await (impl-acf.js, after R2's prototype). V8 carries the
// continuation-preserved embedder data (node's AsyncContextFrame) into every promise reaction; this realm has no such
// hook, and an async function resumed from an await is no call of then(). So the source says it itself:
//   await x            ->  __wp_acf.r(__wp_f = __wp_acf.c(), await __wp_acf.t((x)))    the frame taken before, set
//                          again after (t: a thenable's then() called in it; x in parentheses of its own: await (a, b);
//                          a space before t: await[a], minified)
//   yield x            ->  the same, in an async generator (it resumes in its own frame)
//   catch / finally    ->  their block starts with __wp_acf.s(__wp_f)     (the await that threw set nothing)
//   for await (...) s  ->  { __wp_f = __wp_acf.c(); for await (...) { __wp_acf.s(__wp_f); s } __wp_acf.s(__wp_f); }
//   async (x) => e     ->  async (x) => { var __wp_f = __wp_acf.c(); return (e); }
// and each async function that does so starts with var __wp_f = __wp_acf.c() (a module with top-level await: at its
// start). No microtask more than before: the order of execution stays the same. An eval("...") whose string has an
// await is rewritten too (webpack's eval devtools put the modules there). Also used at build time on node's lib.
export const ACF_HINT = /\bawait\b|\byield\b/;
export const ACF_VERSION = 4;

/**
 * The edits ([start, end, text]: insertions, one per place, and replacements, none overlapping) for src, whose ESTree
 * (acorn) is ast. parse(code) parses an eval string (a script); without it eval strings are left as they are.
 * topLevel: false leaves a module's top-level awaits (and for await) alone.
 */
export function acfEdits(src, ast, parse, { topLevel = true } = {}) {
  // Insertions: { at, t, open, outer, i }. At one place, what closes comes before what opens; of what opens, the outer
  // first (the function's, then in the order of the walk, outer before inner); of what closes, the inner first.
  const ins = [], replaced = [];
  const open = (at, t, outer = false) => ins.push({ at, t, open: true, outer, i: ins.length });
  const close = (at, t, outer = false) => ins.push({ at, t, open: false, outer, i: ins.length });
  const prologueEnd = (body) => { let at = -1; for (const s of body) { if (s.type === "ExpressionStatement" && s.directive !== undefined) at = s.end; else break; } return at; };
  const uses = new Set();
  // fn: the nearest function (or the Program, a module's top-level await); labeled: a for await under labels.
  const visit = (n, fn, parent) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) { for (const x of n) visit(x, fn, parent); return; }
    if (typeof n.type !== "string") return;
    const inner = n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression" ? n : fn;
    const asyncFn = fn && (fn.async || fn.type === "Program");
    switch (n.type) {
      case "AwaitExpression":
        if (asyncFn) { uses.add(fn); open(n.start, "__wp_acf.r(__wp_f = __wp_acf.c(), "); open(n.argument.start, " __wp_acf.t(("); close(n.argument.end, "))"); close(n.end, ")"); }
        break;
      case "YieldExpression":
        if (fn?.async && fn.generator) { uses.add(fn); open(n.start, "__wp_acf.r(__wp_f = __wp_acf.c(), "); close(n.end, ")"); }
        break;
      case "ForOfStatement":
        if (n.await && asyncFn) {
          uses.add(fn);
          const outer = parent?.type === "LabeledStatement" ? labeledRoot(parent) : n;
          open(outer.start, "{ __wp_f = __wp_acf.c(); "); close(outer.end, " __wp_acf.s(__wp_f); }");
          if (n.body.type === "BlockStatement") open(n.body.start + 1, " __wp_acf.s(__wp_f);");
          else { open(n.body.start, "{ __wp_acf.s(__wp_f); "); close(n.body.end, " }"); }
        }
        break;
      case "CatchClause":
        if (asyncFn) { uses.add(fn); open(n.body.start + 1, " __wp_acf.s(__wp_f);"); }
        break;
      case "TryStatement":
        if (asyncFn && n.finalizer) { uses.add(fn); open(n.finalizer.start + 1, " __wp_acf.s(__wp_f);"); }
        break;
      case "CallExpression":
        if (parse && n.callee.type === "Identifier" && n.callee.name === "eval" && n.arguments[0]?.type === "Literal" && typeof n.arguments[0].value === "string" && ACF_HINT.test(n.arguments[0].value)) {
          const a = n.arguments[0];
          try {
            const code = a.value, sub = parse(code);
            const e = acfEdits(code, sub, parse);
            if (e.length) replaced.push([a.start, a.end, JSON.stringify(applyEdits(code, e))]);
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
  visit(ast.body, ast.sourceType === "module" && topLevel ? ast : null, ast);
  for (const f of uses) {
    // A module: after its hashbang line.
    if (f.type === "Program") { open(src.startsWith("#!") ? (src.indexOf("\n") + 1 || src.length) : 0, "var __wp_f = __wp_acf.c();", true); continue; }
    // An expression body: from after the arrow (its parentheses, outside the body's range, are inside the return).
    if (f.body.type !== "BlockStatement") { open(src.lastIndexOf("=>", f.body.start) + 2, " { var __wp_f = __wp_acf.c(); return (", true); close(f.end, "); }", true); continue; }
    const p = prologueEnd(f.body.body);
    open(p >= 0 ? p : f.body.start + 1, " var __wp_f = __wp_acf.c();", true);
  }
  const byPlace = new Map();
  for (const x of ins) { const l = byPlace.get(x.at); if (l) l.push(x); else byPlace.set(x.at, [x]); }
  const rank = (x) => (x.open ? 1e9 + (x.outer ? -1e8 : x.i) : x.outer ? 1e8 : -x.i);
  const edits = [...replaced];
  for (const [at, l] of byPlace) edits.push([at, at, l.sort((a, b) => rank(a) - rank(b)).map((x) => x.t).join("")]);
  return edits;
}

/** Applies edits that do not overlap (an insertion at the start of a replaced range goes before it), in one pass. */
export function applyEdits(src, edits) {
  const sorted = [...edits].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const parts = [];
  let at = 0;
  for (const [s, e, t] of sorted) { parts.push(src.slice(at, s), t); at = e; }
  parts.push(src.slice(at));
  return parts.join("");
}
