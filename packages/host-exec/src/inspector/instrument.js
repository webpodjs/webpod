// The host inspector's instrumentation (docs/design/host-inspector.md, section 3): the code host mode compiles while
// the inspector is open, with probes the debugger agent (src/inspector/agent.js) arms, on src/inspector/runtime.js.
// Like coverage's (src/coverage.js), it only adds text and no line break, so positions map back (positionMap of its
// edits), but at the very end of a top level, after all of the source (which may end in a line comment).
//
// For a script of id S, a function F of depth D (the top level: 0) and a breakable location K:
//   function body   { DIRECTIVES function __wp_aD(__wp_i,__wp_s,__wp_v){...} BODY }   its scope's accessor: binding
//                   __wp_i read (-1: the enclosing function's accessor, the closure scopes), or written with __wp_v
//                   when __wp_s (names of ours: a binding of the program's of any other name stays visible)
//   statement       ;__wp_b$S[K]&&__wp_d.h(S,K,__wp_aD,BLK,()=>this);STATEMENT
//                   (the first of a loop's body also tests the pause word: (Atomics.load(__wp_P,0)|__wp_b$S[K]), so
//                   that a pause request stops a busy loop; BLK: the block scopes' accessor, or 0)
//   throw x         throw __wp_d.th(S,K,__wp_aD,BLK,()=>this,(x))        (pause on exceptions, at the throw)
//   concise arrow   => {function __wp_aD(...){...};PROBE return (EXPR)}
// The top level's accessor is __wp_a$S, a binding of its own (a script's, a module's or a CommonJS body's).
// Code of the full tier (opts.frames: the program's own, not node_modules') also keeps the shadow stack the paused
// call frames' scopes come from (a frame entry per call: an outer frame's variables):
//   entry           __wp_d.e(S,F,__wp_aD);                                 (after the accessor)
//   return x        return __wp_d.o((x))       end of body: ;__wp_d.o();   (left)
//   await x         __wp_d.r(S,F,__wp_aD,await __wp_d.y((x)))              (left while it waits, entered again)
//   yield x         __wp_d.g(S,F,__wp_aD,yield __wp_d.y((x)))              (bare yield: (__wp_d.y(),yield))
//   for await       its iterable __wp_d.fa((y)); its body and what follows the loop start with __wp_d.k(S,F,__wp_aD)
//   catch, finally  their block starts with __wp_d.k(S,F,__wp_aD)          (frames a throw went past: gone)

const NOT_BREAKABLE = new Set(["FunctionDeclaration", "EmptyStatement", "ImportDeclaration", "ExportAllDeclaration"]);
const isFn = (n) => n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression";
const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement"]);

// Each insertion is marked with its length, so that strip() takes it out again (Function.prototype.toString: code
// that sends a function's source elsewhere, a Worker or a page, must not get names it cannot reach). The marker starts
// with a space: after a "/" (a / await x) it is no line comment.
const MARK = " /*@wp";
const mark = (t) => MARK + t.length + "*/" + t;
/** source without what instrument() inserted (the whole code, or a function's source text). */
export function strip(s) {
  if (typeof s !== "string" || !s.includes(MARK)) return s;
  let out = "", from = 0;
  for (let i = s.indexOf(MARK); i >= 0; i = s.indexOf(MARK, from)) {
    const e = s.indexOf("*/", i + MARK.length), n = Number(s.slice(i + MARK.length, e));
    if (e < 0 || !Number.isInteger(n)) { out += s.slice(from, i + 1); from = i + 1; continue; }
    out += s.slice(from, i);
    from = e + 2 + n;
  }
  return out + s.slice(from);
}

/** The identifiers a binding pattern declares. */
function patternNames(p, out = []) {
  if (!p) return out;
  switch (p.type) {
    case "Identifier": out.push(p.name); break;
    case "ObjectPattern": for (const q of p.properties) patternNames(q.type === "RestElement" ? q.argument : q.value, out); break;
    case "ArrayPattern": for (const q of p.elements) patternNames(q, out); break;
    case "RestElement": patternNames(p.argument, out); break;
    case "AssignmentPattern": patternNames(p.left, out); break;
  }
  return out;
}

/**
 * instrument(source, { parse, sid, kind, params, frames }) -> { code, edits, fns, locs, blocks, tries }
 *  - kind: "script", "module", or "function" (a CommonJS module, a vm.compileFunction body; params: its parameters)
 *  - frames: the full tier (the shadow stack)
 *  - fns: [{ name, start, end, line, column, parent, names, writable, async, generator, arrow }] per function F (0:
 *    the top level); names: its scope's bindings in its accessor's order, writable: whether each can be assigned
 *  - locs: Int32Array of [line, column, F, block, offset, flags] per location K (0-based, the source's; flags: 1 a
 *    function's end, 2 a debugger statement, 4 a return, 8 in a try block with a catch of its function)
 *  - blocks: [{ names, writable, parent }]: block scopes; a location's BLK indexes its block's chain, innermost first,
 *    a name once
 *  - tries: [start, end, ...] of the try blocks with a catch (source offsets), for caught exceptions' prediction
 *  - edits: [position, position, text] by position, what positionMap takes
 */
export const LOC = 6;
export const LOC_END = 1, LOC_DEBUGGER = 2, LOC_RETURN = 4, LOC_TRY = 8;
export function instrument(source, { parse, sid, kind = "script", params = [], frames = false }) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: kind === "module" ? "module" : "script", allowHashBang: true, allowReturnOutsideFunction: kind === "function", allowAwaitOutsideFunction: kind === "module" });
  const lineStarts = [0];
  for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const lc = (pos) => { let lo = 0, hi = lineStarts.length; while (lo < hi) { const m = (lo + hi) >> 1; if (lineStarts[m] <= pos) lo = m + 1; else hi = m; } return [lo - 1, pos - lineStarts[lo - 1]]; };
  // Insertions [pos, order, text]: at one place the closing texts first, inner ones before outer ones, then the
  // opening ones, outer ones first.
  const ins = [];
  let seq = 0;
  const open = (pos, depth, text) => ins.push([pos, 2e6 + depth * 1e3 + (seq++ % 1e3) / 1e3, text]);
  const close = (pos, depth, text) => ins.push([pos, 1e6 - depth * 1e3 + (seq++ % 1e3) / 1e3, text]);
  const fns = [], locs = [], blocks = [], tries = [];
  const A = (d) => (d === 0 ? "__wp_a$" + sid : "__wp_a" + d);
  const B = "__wp_b$" + sid;
  const accessorBody = (names, writable, parent) => {
    let get = parent ? "case -1:return " + parent + ";" : "", set = "";
    names.forEach((n, i) => { get += "case " + i + ":return " + n + ";"; if (writable[i]) set += "case " + i + ":" + n + "=__wp_v;break;"; });
    return "{if(__wp_s){switch(__wp_i){" + set + "}return}switch(__wp_i){" + get + "}}";
  };
  const varNames = (body, out, writable) => {
    const walk = (n) => {
      if (!n || typeof n.type !== "string" || isFn(n) || n.type === "ClassDeclaration" || n.type === "ClassExpression") return;
      if (n.type === "VariableDeclaration") { if (n.kind === "var") for (const x of n.declarations) for (const y of patternNames(x.id)) { out.push(y); writable.push(true); } return; }
      switch (n.type) {
        case "BlockStatement": case "StaticBlock": for (const s of n.body) walk(s); return;
        case "IfStatement": walk(n.consequent); walk(n.alternate); return;
        case "ForStatement": walk(n.init); walk(n.body); return;
        case "ForInStatement": case "ForOfStatement": walk(n.left); walk(n.body); return;
        case "WhileStatement": case "DoWhileStatement": case "LabeledStatement": case "WithStatement": walk(n.body); return;
        case "SwitchStatement": for (const c of n.cases) for (const s of c.consequent) walk(s); return;
        case "TryStatement": walk(n.block); walk(n.handler?.body); walk(n.finalizer); return;
        case "ExportNamedDeclaration": case "ExportDefaultDeclaration": walk(n.declaration); return;
      }
    };
    for (const s of body) walk(s);
  };
  const lexNames = (list, out, writable) => {
    for (let s of list) {
      if (s.type === "ExportNamedDeclaration" || s.type === "ExportDefaultDeclaration") s = s.declaration ?? s;
      if (!s) continue;
      if (s.type === "VariableDeclaration" && s.kind !== "var") for (const x of s.declarations) for (const y of patternNames(x.id)) { out.push(y); writable.push(s.kind === "let"); }
      if (s.type === "ClassDeclaration" && s.id) { out.push(s.id.name); writable.push(true); }
      if (s.type === "FunctionDeclaration" && s.id) { out.push(s.id.name); writable.push(true); }
      if (s.type === "ImportDeclaration") for (const sp of s.specifiers) { out.push(sp.local.name); writable.push(false); }
    }
  };
  const lex = (list) => { const n = [], w = []; lexNames(list, n, w); return [n, w]; };
  const uniq = (names, writable) => {
    const seen = new Set(), n = [], w = [];
    names.forEach((x, i) => { if (seen.has(x) || x.startsWith("__wp_")) return; seen.add(x); n.push(x); w.push(writable[i]); });
    return { names: n, writable: w };
  };
  const newBlock = ([names, writable], parent) => {
    const u = uniq(names, writable);
    if (!u.names.length) return parent;
    blocks.push({ names: u.names, writable: u.writable, parent });
    return blocks.length - 1;
  };
  const blkCache = new Map();
  const blk = (b) => {
    if (b < 0) return "0";
    let t = blkCache.get(b);
    if (t === undefined) {
      const names = [], writable = [], seen = new Set();
      for (let x = b; x >= 0; x = blocks[x].parent) blocks[x].names.forEach((n, i) => { if (!seen.has(n)) { seen.add(n); names.push(n); writable.push(blocks[x].writable[i]); } });
      t = "(__wp_i,__wp_s,__wp_v)=>" + accessorBody(names, writable, null);
      blkCache.set(b, t);
    }
    return t;
  };
  // fn: { id, depth, async, generator, inTry }
  const at = (fn, k, b) => sid + "," + k + "," + A(fn.depth) + "," + blk(b) + ",()=>this";
  const location = (pos, fn, b, flags) => {
    const k = locs.length / LOC;
    const [l, c] = lc(pos);
    locs.push(l, c, fn.id, b, pos, flags | (fn.inTry ? LOC_TRY : 0));
    return k;
  };
  // A probe: at the place at (the location's pos unless given); a script's top level keeps its completion value
  // (vm.runInThisContext's result), so there the probe is a block of a declaration, which has none.
  const probe = (pos, fn, b, depth, { lead = ";", place = pos, end = false, flags = 0, loop = false } = {}) => {
    const k = location(pos, fn, b, flags);
    const test = (loop ? "(Atomics.load(__wp_P,0)|" + B + "[" + k + "])" : B + "[" + k + "]") + "&&__wp_d.h(" + at(fn, k, b) + ")";
    (end ? close : open)(place, depth, kind === "script" && fn.depth === 0 ? lead + "{let __wp_v=" + test + "}" : lead + test + ";");
    return k;
  };
  // An expression's probe (a loop's test and update, where V8 breaks too): (PROBE, expression).
  const exprProbe = (n, fn, b, depth) => {
    if (!n) return;
    const k = location(n.start, fn, b, 0);
    open(n.start, depth, "(" + B + "[" + k + "]&&__wp_d.h(" + at(fn, k, b) + "),");
    close(n.end, depth, ")");
  };
  const enterText = (fn) => (frames ? "__wp_d.e(" + sid + "," + fn.id + "," + A(fn.depth) + ");" : "");
  const resumeArgs = (fn) => sid + "," + fn.id + "," + A(fn.depth);

  const visit = (n, fn, b, d) => {
    if (!n || typeof n.type !== "string") return;
    switch (n.type) {
      case "FunctionDeclaration": case "FunctionExpression": case "ArrowFunctionExpression": return func(n, fn, d);
      case "ClassDeclaration": case "ClassExpression":
        visit(n.superClass, fn, b, d + 1);
        for (const m of n.body.body) {
          if (m.computed) visit(m.key, fn, b, d + 1);
          if (m.type === "StaticBlock") staticBlock(m, fn, d + 1);
          else if (m.value) visit(m.value, { ...fn, inTry: false }, b, d + 1);
        }
        return;
      case "AwaitExpression":
        if (frames) {
          open(n.start, d, "__wp_d.r(" + resumeArgs(fn) + ",");
          open(n.start + 5, d, " __wp_d.y((");
          visit(n.argument, fn, b, d + 1);
          close(n.end, d, ")))");
          return;
        }
        break;
      case "YieldExpression":
        if (frames) {
          if (n.argument) {
            open(n.start, d, "__wp_d.g(" + resumeArgs(fn) + ",");
            open(n.delegate ? source.indexOf("*", n.start + 5) + 1 : n.start + 5, d, " __wp_d.y((");
            visit(n.argument, fn, b, d + 1);
            close(n.end, d, ")))");
          } else {
            open(n.start, d, "__wp_d.g(" + resumeArgs(fn) + ",(__wp_d.y(),");
            close(n.end, d, "))");
          }
          return;
        }
        break;
    }
    for (const k in n) {
      if (k === "type" || k === "start" || k === "end") continue;
      const v = n[k];
      if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === "string") visit(c, fn, b, d + 1); }
      else if (v && typeof v.type === "string") visit(v, fn, b, d + 1);
    }
  };
  // A statement of a statement list (list), of a statement's place (wrapped in braces, its probe in them: "body"), or
  // a labelled one's ("label": no probe, the label's is its).
  const statement = (s, fn, b, d, where, loop = false) => {
    const wrap = where === "body" && s.type !== "BlockStatement";
    if (wrap) open(s.start, d - 1, "{");
    const breakable = (where === "list" || wrap) && !NOT_BREAKABLE.has(s.type) && !(s.type === "ExpressionStatement" && s.directive !== undefined) &&
      !(s.type === "ExportNamedDeclaration" && (!s.declaration || s.declaration.type === "FunctionDeclaration")) &&
      !(s.type === "ExportDefaultDeclaration" && s.declaration?.type === "FunctionDeclaration");
    let k = -1;
    if (breakable) k = probe(s.start, fn, b, d, { loop, flags: s.type === "DebuggerStatement" ? LOC_DEBUGGER : s.type === "ReturnStatement" ? LOC_RETURN : 0 });
    body(s, fn, b, d, k);
    if (wrap) close(s.end, d - 1, "}");
  };
  const loopBody = (s, fn, b, d) => {
    // The body's first probe tests the pause word too.
    if (s.type === "BlockStatement") {
      const nb = newBlock(lex(s.body), b);
      s.body.forEach((x, i) => statement(x, fn, nb, d + 2, "list", i === 0));
      if (!s.body.length) probe(s.start + 1, fn, b, d + 2, { loop: true });
      return;
    }
    statement(s, fn, b, d + 1, "body", true);
  };
  const body = (s, fn, b, d, k) => {
    switch (s.type) {
      case "BlockStatement": return list(s.body, fn, newBlock(lex(s.body), b), d + 1);
      case "LabeledStatement": return statement(s.body, fn, b, d + 1, "label");
      case "IfStatement": visit(s.test, fn, b, d + 1); statement(s.consequent, fn, b, d + 1, "body"); if (s.alternate) statement(s.alternate, fn, b, d + 1, "body"); return;
      case "ForStatement": {
        const fb = s.init?.type === "VariableDeclaration" && s.init.kind !== "var" ? newBlock(lex([s.init]), b) : b;
        visit(s.init, fn, fb, d + 1);
        exprProbe(s.test, fn, fb, d + 1); visit(s.test, fn, fb, d + 2);
        exprProbe(s.update, fn, fb, d + 1); visit(s.update, fn, fb, d + 2);
        return loopBody(s.body, fn, fb, d + 1);
      }
      case "ForInStatement": case "ForOfStatement": {
        const fb = s.left.type === "VariableDeclaration" && s.left.kind !== "var" ? newBlock(lex([s.left]), b) : b;
        visit(s.left, fn, fb, d + 1);
        if (s.await && frames) {
          const kt = "__wp_d.k(" + resumeArgs(fn) + ");";
          open(s.right.start, d + 1, "__wp_d.fa((");
          visit(s.right, fn, b, d + 2);
          close(s.right.end, d + 1, "))");
          if (s.body.type === "BlockStatement") open(s.body.start + 1, d + 3, kt);
          else { open(s.body.start, d + 1, "{" + kt); close(s.body.end, d + 1, "}"); }
          loopBody(s.body, fn, fb, d + 1);
          close(s.end, d, ";" + kt);
          return;
        }
        visit(s.right, fn, b, d + 1);
        return loopBody(s.body, fn, fb, d + 1);
      }
      case "WhileStatement": exprProbe(s.test, fn, b, d + 1); visit(s.test, fn, b, d + 2); return loopBody(s.body, fn, b, d + 1);
      case "DoWhileStatement": loopBody(s.body, fn, b, d + 1); exprProbe(s.test, fn, b, d + 1); return visit(s.test, fn, b, d + 2);
      case "WithStatement": visit(s.object, fn, b, d + 1); return statement(s.body, fn, b, d + 1, "body");
      case "SwitchStatement": {
        visit(s.discriminant, fn, b, d + 1);
        const sb = newBlock(lex(s.cases.flatMap((c) => c.consequent)), b);
        for (const c of s.cases) { visit(c.test, fn, sb, d + 1); for (const x of c.consequent) statement(x, fn, sb, d + 2, "list"); }
        return;
      }
      case "TryStatement": {
        const kt = frames ? "__wp_d.k(" + resumeArgs(fn) + ");" : "";
        if (s.handler) tries.push(s.block.start, s.block.end);
        list(s.block.body, s.handler ? { ...fn, inTry: true } : fn, newBlock(lex(s.block.body), b), d + 1);
        if (s.handler) {
          const h = s.handler, pn = patternNames(h.param);
          const cb = newBlock([pn, pn.map(() => true)], b);
          if (h.param) visit(h.param, fn, cb, d + 1);
          if (kt) open(h.body.start + 1, d + 2, kt);
          list(h.body.body, fn, newBlock(lex(h.body.body), cb), d + 2);
        }
        if (s.finalizer) {
          if (kt) open(s.finalizer.start + 1, d + 2, kt);
          list(s.finalizer.body, fn, newBlock(lex(s.finalizer.body), b), d + 1);
        }
        return;
      }
      case "ReturnStatement":
        if (frames && fn.depth > 0 || frames && kind === "function") {
          if (s.argument) { open(s.argument.start, d + 1, "__wp_d.o(("); visit(s.argument, fn, b, d + 2); close(s.argument.end, d + 1, "))"); }
          else open(s.start + 6, d + 1, " __wp_d.o()");
          return;
        }
        return visit(s.argument, fn, b, d + 1);
      case "ThrowStatement":
        open(s.argument.start, d + 1, "__wp_d.th(" + at(fn, k, b) + ",(");
        visit(s.argument, fn, b, d + 2);
        close(s.argument.end, d + 1, "))");
        return;
      case "ExportNamedDeclaration": case "ExportDefaultDeclaration": {
        const x = s.declaration;
        if (!x) return;
        if (x.type === "FunctionDeclaration" || x.type === "ClassDeclaration" || x.type === "VariableDeclaration") return body(x, fn, b, d + 1, k);
        return visit(x, fn, b, d + 1);
      }
      case "VariableDeclaration": for (const x of s.declarations) { visit(x.id, fn, b, d + 1); visit(x.init, fn, b, d + 1); } return;
      case "FunctionDeclaration": return func(s, fn, d);
      default: return visit(s, fn, b, d);
    }
  };
  const list = (stmts, fn, b, d) => { for (const s of stmts) statement(s, fn, b, d + 1, "list"); };
  const prologueEnd = (stmts) => { let e = -1; for (const s of stmts) { if (s.type === "ExpressionStatement" && s.directive !== undefined) e = s.end; else break; } return e; };

  const func = (n, parent, d) => {
    const id = fns.length;
    const fn = { id, depth: parent.depth + 1, async: n.async, generator: n.generator, inTry: false };
    const names = [], writable = [];
    for (const p of n.params) for (const x of patternNames(p)) { names.push(x); writable.push(true); }
    const concise = n.body.type !== "BlockStatement";
    if (!concise) { varNames(n.body.body, names, writable); lexNames(n.body.body, names, writable); }
    const u = uniq(names, writable);
    const [line, column] = lc(n.start);
    fns.push({ name: n.id?.name ?? "", start: n.start, end: n.end, line, column, parent: parent.id, names: u.names, writable: u.writable, async: !!n.async, generator: !!n.generator, arrow: n.type === "ArrowFunctionExpression" });
    for (const p of n.params) visit(p, parent, -1, d + 1);
    const head = "function " + A(fn.depth) + "(__wp_i,__wp_s,__wp_v)" + accessorBody(u.names, u.writable, A(parent.depth)) + enterText(fn);
    if (concise) {
      const arrow = source.lastIndexOf("=>", n.body.start) + 2;
      open(arrow, d, "{" + head);
      probe(n.body.start, fn, -1, d + 0.5, { lead: "", place: arrow, flags: LOC_RETURN });
      open(arrow, d + 1, frames ? "return __wp_d.o((" : "return (");
      visit(n.body, fn, -1, d + 2);
      close(n.end, d + 1, frames ? "))" : ")");
      close(n.end, d, "}");
      return;
    }
    const pe = prologueEnd(n.body.body), place = pe >= 0 ? pe : n.body.start + 1;
    open(place, d, (pe >= 0 && source[pe - 1] !== ";" ? ";" : "") + head);
    list(n.body.body, fn, -1, d + 1);
    // An empty body: its texts in their order at the one place.
    const empty = place === n.body.end - 1;
    probe(n.body.end - 1, fn, -1, d + 1, { end: !empty, flags: LOC_END });
    if (frames) (empty ? open : close)(n.body.end - 1, empty ? d + 2 : d, ";__wp_d.o();");
  };
  const staticBlock = (n, parent, d) => {
    const id = fns.length;
    const fn = { id, depth: parent.depth + 1, async: false, generator: false, inTry: false };
    const names = [], writable = [];
    varNames(n.body, names, writable); lexNames(n.body, names, writable);
    const u = uniq(names, writable);
    const [line, column] = lc(n.start);
    fns.push({ name: "<static_initializer>", start: n.start, end: n.end, line, column, parent: parent.id, names: u.names, writable: u.writable, async: false, generator: false, arrow: false });
    const place = source.indexOf("{", n.start + 6) + 1, empty = place === n.end - 1;
    open(place, d, "function " + A(fn.depth) + "(__wp_i,__wp_s,__wp_v)" + accessorBody(u.names, u.writable, A(parent.depth)) + enterText(fn));
    list(n.body, fn, -1, d + 1);
    probe(n.end - 1, fn, -1, d + 1, { end: !empty, flags: LOC_END });
    if (frames) (empty ? open : close)(n.end - 1, empty ? d + 2 : d, ";__wp_d.o();");
  };

  // The top level.
  const top = { id: 0, depth: 0, async: kind === "module", generator: false, inTry: false };
  {
    const names = [], writable = [];
    if (kind === "function") for (const p of params) { names.push(p); writable.push(true); }
    varNames(ast.body, names, writable); lexNames(ast.body, names, writable);
    const u = uniq(names, writable);
    fns.push({ name: "", start: 0, end: source.length, line: 0, column: 0, parent: -1, names: u.names, writable: u.writable, async: kind === "module", generator: false, arrow: false });
    const pe = prologueEnd(ast.body);
    // After the directive prologue; after a hashbang line (its line has no room left), at the first statement.
    const place = pe >= 0 ? pe : source.startsWith("#!") ? (ast.body[0]?.start ?? source.length) : 0;
    const semi = pe >= 0 && source[pe - 1] !== ";" ? ";" : "";
    const acc = "(__wp_i,__wp_s,__wp_v)=>" + accessorBody(u.names, u.writable, null);
    // (a script's top level: declarations, which keep its completion value)
    open(place, 0, semi + (kind === "module" ? "const " : "let ") + A(0) + "=" + acc + ";" + (frames ? (kind === "script" ? "{let __wp_v=" + enterText(top) + "}" : enterText(top)) : ""));
    list(ast.body, top, -1, 1);
    const empty = place === source.length;
    probe(source.length, top, -1, 1, { lead: "\n;", end: !empty, flags: LOC_END });
    if (frames) (empty ? open : close)(source.length, empty ? 2 : 0, kind === "script" ? "{let __wp_v=__wp_d.o()}" : ";__wp_d.o();");
  }

  ins.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const edits = [];
  for (const [p, , t] of ins) { const last = edits[edits.length - 1]; if (last && last[0] === p) last[2] += t; else edits.push([p, p, t]); }
  for (const e of edits) e[2] = mark(e[2]);
  let out = "", from = 0;
  for (const [p, , t] of edits) { out += source.slice(from, p) + t; from = p; }
  out += source.slice(from);
  return { code: out, edits, fns, locs: Int32Array.from(locs), blocks, tries: Int32Array.from(tries) };
}
